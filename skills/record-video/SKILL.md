---
name: record-video
description: Record an MP4 video of an activity you carry out (terminal commands, a browser flow, a desktop app, or several of them cut into one video) and verify that it plays before you hand it over. Use when asked to record, film, screencast or make a video, demo or proof of something being done.
---

# Record video

`scripts/record-video.mjs` (in this skill's folder, called `$RV` below) runs a **scenario**, a list of scenes, while recording each one. It joins the scenes into one H.264 MP4 that plays on phones, in browsers and in chat apps, and then verifies the file. The commands in a scenario really run: terminals are real shells in a real pseudo-terminal, and the browser is a real Chromium. Nothing is mocked.

| Scene      | Records                                                                                                                             |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `terminal` | One or more shells side by side, with typed commands, live output, colors and TUIs. Long idle gaps are shortened                     |
| `browser`  | A Chromium page driven step by step (goto, click, fill, press, wait, scroll, screenshot), with a visible cursor and click ripples   |
| `desktop`  | Any X11 app on a virtual display (Xvfb)                                                                                             |
| `title`    | A title card                                                                                                                        |
| `image`    | A still image, such as a screenshot or a chart, shown for a few seconds                                                             |

The skill drives and records its own Chromium, so a browser flow goes in a `browser` scene even when your host has its own browser or screen recorder. That way the video gets captions, the visible cursor, phone devices (`browser.device`) and the same checks. Use `convert` only for a video that already exists.

Shells keep running across scenes. A server started in one terminal scene still serves the browser scene that follows, and a later terminal scene shows everything it printed in between.

## Steps

1. **Check the tools.** Run `node $RV doctor`. If `ok` is false, run `bash <skill>/scripts/setup.sh`, which needs network access once. Done when `doctor` prints `"ok": true`.
2. **Write the scenario.** Plan the story the viewer should see, one scene per beat, with a `caption` on each scene saying what is happening. Write it as JSON following [SCENARIO.md](SCENARIO.md). Starting points are in `examples/`. Put the scenario and the output in a scratch or temp folder, outside the user's repo unless they ask otherwise. For a plain run of terminal commands, skip the file: `node $RV terminal --out DIR --title "..." -- "cmd 1" "cmd 2"`.
3. **Record.** Run `node $RV run scenario.json --out DIR`. It prints a JSON report, also saved as `DIR/report.json`, and exits 1 when `ok` is false. On a failed step, `failure` names the scene and the error, and the video holds everything up to the failure. Fix the scenario or the app and run again. Done when `ok` is true.
4. **Watch it.** Open `contactSheet` with your image viewer: a grid of labelled frames, one or more per scene. Confirm each scene shows what its caption claims, with no blank frames, error pages or cut-off text. Done when every scene checks out. When one does not, fix the scenario and record again.
5. **Hand it over.** Give the absolute path of the MP4 (`video`) and of the contact sheet. In a chat that renders media, such as T3 Code, embed the video as `![what it shows](/abs/path/video.mp4)`. Mention any `warnings` (non-zero exit codes) and the screenshots you took.

## Other commands

- `node $RV verify <file.mp4>` checks a video made some other way and writes a contact sheet next to it.
- `node $RV convert <input> [out.mp4]` re-encodes any video (such as a WebM from Playwright, or a screen recording) into a verified H.264 MP4.

## What verification checks

The MP4 is H.264 in `yuv420p` with even dimensions. Its `moov` atom comes before `mdat`, so it starts playing before it finishes downloading. It decodes from the first frame to the last with no errors, and its length matches the sum of the scenes. These are the conditions under which iPhones, Safari and chat previews play a video. WebM, VP9 and `yuv444p` files show "Video unavailable" on iOS, which is why every output goes through this check.

## Gotchas

- There is no audio track.
- Each recorded scene runs in real time. Terminal replays shorten idle gaps to `maxIdle` (1.5 s by default). An explicit `pause` keeps its full length.
- Terminal scenes need Linux or macOS with `python3` and `bash`. Desktop scenes need `Xvfb`, and `xdotool` for input.
- A scenario runs commands on this machine for real. Record against seed or demo data, because the video shows everything on screen.
- Shells start with `bash --noprofile` and a minimal rc, so `~/.bashrc` is not read. Set `env.PATH` in the scenario, or give `sessions.<name>.rc`, when a command needs tools that `~/.bashrc` would add.
- Every shell, background job, desktop app and Xvfb the scenario starts is stopped when the run ends, so servers do not keep running afterwards.
