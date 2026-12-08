use std::sync::{Arc, atomic::{AtomicBool, AtomicU64, Ordering}};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose::STANDARD, Engine};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};

const SAMPLE_INTERVAL: Duration = Duration::from_millis(1500);
const SETTLE_DWELL: Duration = Duration::from_millis(1500);
const MAX_CAPTURE: (u32, u32) = (960, 540);
const SIDE_CAR_OCR: &str = "http://127.0.0.1:8095/ocr";
const AGENT_OS_CONTEXT: &str = "http://127.0.0.1:8787/api/context";

#[derive(Clone, Default)]
pub struct SensorControl {
    running: Arc<AtomicBool>,
    paused: Arc<AtomicBool>,
    cooldown_at_ms: Arc<AtomicU64>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextState {
    pub active_app: String,
    pub window_title: String,
    pub saliency_score: f32,
    pub ocr_snippet: String,
    pub recent_entities: Vec<String>,
    pub updated_at: String,
}

#[tauri::command]
pub fn sensor_start(app: AppHandle, state: State<'_, SensorControl>) -> Result<(), String> {
    start_sensor(app, state.inner().clone());
    Ok(())
}

#[tauri::command]
pub fn sensor_stop(state: State<'_, SensorControl>) {
    state.running.store(false, Ordering::Relaxed);
}

#[tauri::command]
pub fn sensor_pause(paused: bool, state: State<'_, SensorControl>) {
    state.paused.store(paused, Ordering::Relaxed);
}

#[tauri::command]
pub fn sensor_mark_cooldown(state: State<'_, SensorControl>) {
    state.cooldown_at_ms.store(unix_ms(), Ordering::Relaxed);
}

pub fn start_sensor(app: AppHandle, control: SensorControl) {
    if control.running.swap(true, Ordering::AcqRel) { return; }
    tauri::async_runtime::spawn(async move {
        let mut ticker = tokio::time::interval(SAMPLE_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let client = reqwest::Client::builder().timeout(Duration::from_secs(3)).build().unwrap_or_else(|_| reqwest::Client::new());
        let mut dwell: Option<DwellState> = None;
        let mut previous_settled: Option<SettledState> = None;
        loop {
            ticker.tick().await;
            if !control.running.load(Ordering::Acquire) { break; }
            if control.paused.load(Ordering::Relaxed) { continue; }
            #[cfg(target_os = "windows")]
            let sampled = tokio::task::spawn_blocking(sample_foreground).await.ok().and_then(Result::ok);
            #[cfg(not(target_os = "windows"))]
            let sampled: Option<FrameState> = None;
            let Some(frame) = sampled else { continue; };

            let stable = match dwell.as_mut() {
                Some(candidate) if hamming_distance(candidate.frame.hash, frame.hash) <= 3 => {
                    candidate.frame = frame;
                    candidate.since.elapsed() >= SETTLE_DWELL
                }
                _ => {
                    dwell = Some(DwellState { frame, since: Instant::now() });
                    false
                }
            };
            if !stable { continue; }
            let Some(candidate) = dwell.as_ref().map(|value| value.frame.clone()) else { continue; };
            let changed = previous_settled.as_ref().map(|prev| {
                prev.frame.hash != candidate.hash || prev.frame.hwnd != candidate.hwnd || prev.frame.app != candidate.app || prev.frame.title != candidate.title
            }).unwrap_or(false);
            if !changed {
                if previous_settled.is_none() {
                    previous_settled = Some(SettledState { frame: candidate });
                }
                continue;
            }

            let previous = previous_settled.replace(SettledState { frame: candidate.clone() });
            if let Some(previous) = previous {
                let visual = hamming_distance(previous.frame.hash, candidate.hash) as f32 / 64.0;
                let transition = transition_score(&previous.frame, &candidate);
                let cooldown = cooldown_recovery(control.cooldown_at_ms.load(Ordering::Relaxed), unix_ms());
                let saliency = (0.40 * visual + 0.35 * transition + 0.25 * cooldown).clamp(0.0, 1.0);
                if saliency < 0.45 { continue; }

                #[cfg(target_os = "windows")]
                let jpeg = tokio::task::spawn_blocking({ let hwnd = candidate.hwnd; move || capture_ocr_jpeg(hwnd) }).await.ok().and_then(Result::ok);
                #[cfg(not(target_os = "windows"))]
                let jpeg: Option<Vec<u8>> = None;
                let (ocr_text, entities) = match jpeg {
                    Some(bytes) => ocr(&client, &bytes).await.unwrap_or_default(),
                    None => (String::new(), Vec::new()),
                };
                let context = ContextState {
                    active_app: candidate.app.clone(),
                    window_title: candidate.title.clone(),
                    saliency_score: saliency,
                    ocr_snippet: ocr_text.chars().take(5000).collect(),
                    recent_entities: entities.into_iter().take(12).collect(),
                    updated_at: Utc::now().to_rfc3339(),
                };
                let _ = app.emit("context:updated", &context);
                if saliency >= 0.75 {
                    let payload = serde_json::json!({ "event": "high_saliency_context", "contextState": context });
                    if let Err(error) = client.post(AGENT_OS_CONTEXT).json(&payload).send().await {
                        eprintln!("[sensor] Agent-OS context endpoint unavailable: {error}");
                    }
                }
            }
            dwell = Some(DwellState { frame: candidate, since: Instant::now() });
        }
    });
}

#[derive(Clone)]
struct FrameState { hwnd: isize, app: String, title: String, hash: u64 }
struct DwellState { frame: FrameState, since: Instant }
struct SettledState { frame: FrameState }

fn transition_score(previous: &FrameState, current: &FrameState) -> f32 {
    if previous.hwnd != current.hwnd || previous.app != current.app { 1.0 }
    else if previous.title != current.title { 0.5 }
    else { 0.0 }
}

fn cooldown_recovery(cooldown_at_ms: u64, now_ms: u64) -> f32 {
    if cooldown_at_ms == 0 { return 1.0; }
    let elapsed = now_ms.saturating_sub(cooldown_at_ms) as f32 / 1000.0;
    (1.0 - (-elapsed / 40.0).exp()).clamp(0.0, 1.0)
}

fn unix_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis().min(u64::MAX as u128) as u64
}

fn hamming_distance(a: u64, b: u64) -> u32 { (a ^ b).count_ones() }

fn dhash_from_gray(pixels: &[u8], width: usize, height: usize) -> u64 {
    if width < 2 || height == 0 || pixels.len() < width * height { return 0; }
    let mut hash = 0u64;
    for y in 0..height {
        for x in 0..(width - 1) {
            hash = (hash << 1) | u64::from(pixels[y * width + x] > pixels[y * width + x + 1]);
        }
    }
    hash
}

fn tier(score: f32) -> SaliencyTier {
    if score >= 0.75 { SaliencyTier::High }
    else if score >= 0.45 { SaliencyTier::Medium }
    else { SaliencyTier::Low }
}

#[derive(Debug, PartialEq, Eq)]
enum SaliencyTier { Low, Medium, High }

#[cfg(target_os = "windows")]
fn sample_foreground() -> Result<FrameState, String> {
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowModuleFileNameW, GetWindowRect, GetWindowTextW};
    use windows::Win32::Foundation::RECT;
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.0.is_null() { return Err("no foreground window".into()); }
        let mut rect = RECT::default();
        GetWindowRect(hwnd, &mut rect).map_err(|e| e.to_string())?;
        let width = rect.right.saturating_sub(rect.left).max(1) as u32;
        let height = rect.bottom.saturating_sub(rect.top).max(1) as u32;
        let mut title_buffer = [0u16; 1024];
        let title_length = GetWindowTextW(hwnd, &mut title_buffer).max(0) as usize;
        let title = String::from_utf16_lossy(&title_buffer[..title_length.min(title_buffer.len())]);
        let mut path_buffer = [0u16; 2048];
        let path_length = GetWindowModuleFileNameW(hwnd, &mut path_buffer) as usize;
        let full_path = String::from_utf16_lossy(&path_buffer[..path_length.min(path_buffer.len())]);
        let app = full_path.rsplit(['\\', '/']).next().filter(|s| !s.is_empty()).unwrap_or("unknown").to_string();
        let pixels = capture_scaled(hwnd, rect.left, rect.top, width, height, 9, 8)?;
        let gray = pixels.chunks_exact(4).map(|p| ((p[2] as u16 * 77 + p[1] as u16 * 150 + p[0] as u16 * 29) >> 8) as u8).collect::<Vec<_>>();
        Ok(FrameState { hwnd: hwnd.0 as isize, app, title, hash: dhash_from_gray(&gray, 9, 8) })
    }
}

#[cfg(target_os = "windows")]
fn capture_ocr_jpeg(hwnd_value: isize) -> Result<Vec<u8>, String> {
    use windows::Win32::UI::WindowsAndMessaging::GetWindowRect;
    use windows::Win32::Foundation::HWND;
    unsafe {
        let hwnd = HWND(hwnd_value as *mut std::ffi::c_void);
        let mut rect = windows::Win32::Foundation::RECT::default();
        GetWindowRect(hwnd, &mut rect).map_err(|e| e.to_string())?;
        let width = rect.right.saturating_sub(rect.left).max(1) as u32;
        let height = rect.bottom.saturating_sub(rect.top).max(1) as u32;
        let scale = (MAX_CAPTURE.0 as f64 / width as f64).min(MAX_CAPTURE.1 as f64 / height as f64).min(1.0);
        let out_width = (width as f64 * scale).round().max(1.0) as u32;
        let out_height = (height as f64 * scale).round().max(1.0) as u32;
        let bgra = capture_scaled(hwnd, rect.left, rect.top, width, height, out_width, out_height)?;
        let mut rgb = Vec::with_capacity((out_width * out_height * 3) as usize);
        for px in bgra.chunks_exact(4) { rgb.extend_from_slice(&[px[2], px[1], px[0]]); }
        let image = image::RgbImage::from_raw(out_width, out_height, rgb).ok_or("invalid GDI OCR frame")?;
        let mut jpeg = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, 68)
            .encode_image(&image::DynamicImage::ImageRgb8(image)).map_err(|e| e.to_string())?;
        Ok(jpeg)
    }
}

#[cfg(target_os = "windows")]
unsafe fn capture_scaled(hwnd: windows::Win32::Foundation::HWND, left: i32, top: i32, source_width: u32, source_height: u32, width: u32, height: u32) -> Result<Vec<u8>, String> {
    use std::mem::size_of;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Gdi::{CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDIBits, GetDC, ReleaseDC, SelectObject, StretchBlt, BITMAPINFO, BITMAPINFOHEADER, DIB_RGB_COLORS, SRCCOPY};
    let screen = GetDC(None);
    if screen.0.is_null() { return Err("GetDC failed".into()); }
    let memory = CreateCompatibleDC(Some(screen));
    if memory.0.is_null() { ReleaseDC(None, screen); return Err("CreateCompatibleDC failed".into()); }
    let bitmap = CreateCompatibleBitmap(screen, width as i32, height as i32);
    if bitmap.0.is_null() { DeleteDC(memory); ReleaseDC(None, screen); return Err("CreateCompatibleBitmap failed".into()); }
    let old = SelectObject(memory, bitmap.into());
    let copied = StretchBlt(memory, 0, 0, width as i32, height as i32, Some(screen), left, top, source_width as i32, source_height as i32, SRCCOPY).as_bool();
    SelectObject(memory, old);
    if !copied { DeleteObject(bitmap.into()); DeleteDC(memory); ReleaseDC(None, screen); return Err("StretchBlt failed".into()); }
    let mut info = BITMAPINFO { bmiHeader: BITMAPINFOHEADER { biSize: size_of::<BITMAPINFOHEADER>() as u32, biWidth: width as i32, biHeight: -(height as i32), biPlanes: 1, biBitCount: 32, biCompression: 0, ..Default::default() }, ..Default::default() };
    let mut pixels = vec![0u8; (width * height * 4) as usize];
    let lines = GetDIBits(screen, bitmap, 0, height, Some(pixels.as_mut_ptr().cast()), &mut info, DIB_RGB_COLORS);
    DeleteObject(bitmap.into()); DeleteDC(memory); ReleaseDC(None, screen);
    if lines == 0 { return Err("GetDIBits failed".into()); }
    Ok(pixels)
}

async fn ocr(client: &reqwest::Client, jpeg: &[u8]) -> Result<(String, Vec<String>), String> {
    let response = client.post(SIDE_CAR_OCR)
        .json(&serde_json::json!({ "model":"OCRia-nano-1", "mediaType":"image/jpeg", "imageBase64":STANDARD.encode(jpeg) }))
        .send().await.map_err(|e| e.to_string())?;
    if !response.status().is_success() { return Err(format!("OCR sidecar returned {}", response.status())); }
    let value: serde_json::Value = response.json().await.map_err(|e| e.to_string())?;
    let text = value.get("text").or_else(|| value.get("ocrText")).and_then(|v| v.as_str()).or_else(|| value.pointer("/choices/0/text").and_then(|v| v.as_str())).unwrap_or_default().to_string();
    let entities = extract_entities(&text);
    Ok((text, entities))
}

fn extract_entities(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    for token in text.split_whitespace().map(|s| s.trim_matches(|c: char| !c.is_alphanumeric() && !"_./:\\-".contains(c))) {
        let is_path = token.contains('\\') || token.contains('/') || (token.len() > 2 && token.as_bytes()[1] == b':');
        let is_code = token.len() >= 3 && token.chars().any(|c| c.is_ascii_digit()) && (token.starts_with("ERR") || token.starts_with('E') || token.starts_with("0x"));
        if (is_path || is_code) && !out.iter().any(|value| value == token) { out.push(token.to_string()); }
        if out.len() >= 12 { break; }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dhash_hamming_distance_counts_changed_bits() {
        let first = dhash_from_gray(&[0, 10, 0, 10, 0, 10, 0, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 9, 8);
        let second = first ^ 0b10101;
        assert_eq!(hamming_distance(first, second), 3);
    }
    #[test]
    fn saliency_thresholds_route_to_three_tiers() {
        assert_eq!(tier(0.44), SaliencyTier::Low);
        assert_eq!(tier(0.45), SaliencyTier::Medium);
        assert_eq!(tier(0.749), SaliencyTier::Medium);
        assert_eq!(tier(0.75), SaliencyTier::High);
    }
    #[test]
    fn cooldown_recovers_exponentially_over_two_minutes() {
        assert_eq!(cooldown_recovery(1000, 1000), 0.0);
        assert!(cooldown_recovery(1000, 121_000) > 0.94);
    }
}
