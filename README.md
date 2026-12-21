# ClearFetch

A clean, minimal local web app for saving publicly accessible videos in up to **4K** resolution from **YouTube**, **X (Twitter)**, **Instagram**, **TikTok**, **Reddit**, **Vimeo**, **Facebook**, **Twitch**, and direct video links — all from one simple input bar.

- **Zero npm dependencies** — built with pure Node.js (Node 18+)
- **Exact resolution picker** — 4K (2160p), 2K (1440p), Full HD (1080p), HD (720p), SD (480p), and audio-only (MP3 / M4A)
- **Live download progress** — real-time percentage, speed, and ETA via Server-Sent Events
- **Direct link support** — `.mp4`, `.webm`, `.mov`, and `.m4v` links work immediately even before installing `yt-dlp`
- **Light & dark mode** with automatic system theme detection
- **Private & local-first** — runs locally on your machine with automatic temp-file cleanup and no ads or redirects

## Quick Start

1. **Install Node.js 18+**.
2. **Start the server:**

   ```powershell
   npm start
   ```

   Then open the local URL printed in your terminal.

3. **One-time setup for social media links & 4K merging:**

   Platforms like YouTube serve 1080p/1440p/4K video and audio as separate streams. Installing `yt-dlp` and `ffmpeg` enables full resolution extraction and lossless stream merging.

   - **Windows (PowerShell):**
     ```powershell
     winget install yt-dlp.yt-dlp Gyan.FFmpeg
     ```
   - **macOS (Homebrew):**
     ```bash
     brew install yt-dlp ffmpeg
     ```
   - **Linux:**
     ```bash
     pip install -U yt-dlp && sudo apt install ffmpeg
     ```

   After installing, click **Re-check** in the ClearFetch UI (no restart needed). You can also place `yt-dlp.exe` and `ffmpeg.exe` directly inside a `bin/` folder next to `server.js`.

## Project Structure

```text
clearfetch/
├── package.json       # Scripts (zero runtime dependencies)
├── server.js          # HTTP API, URL/SSRF validation, safe yt-dlp/ffmpeg runner, SSE progress
├── public/
│   ├── index.html     # Clean semantic UI shell
│   ├── styles.css     # Minimal light/dark design system
│   └── app.js         # Platform detection, resolution picker, progress streaming
└── downloads/         # Temporary job storage (auto-cleaned, gitignored)
```

## Responsible Use

ClearFetch is intended for personal, authorized, or public-domain / Creative Commons content that you have permission to download. Please respect creators' copyright and platform Terms of Service. It does **not** bypass DRM, paywalls, or private-account restrictions.


## Use the local engine from a deployed page

A deployed ClearFetch page can hand a YouTube or Instagram URL to the local ClearFetch app on your computer. Install and start ClearFetch locally first (the default local address is `http://127.0.0.1:3000/`). Then paste the link into the deployed page and choose **Open local ClearFetch**. The URL is passed directly to your local app, so media requests and downloads run from your computer rather than the cloud server.

This handoff does not make a platform permit a download or bypass a block. Availability still depends on the platform, the content, your network, and your permission to download it. The deployed page does not send the URL to its own download API for YouTube or Instagram links.
