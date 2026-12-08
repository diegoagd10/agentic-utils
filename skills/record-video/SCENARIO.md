# Scenario format

A scenario is one JSON file. Relative paths in it (`cwd`, `rc`, `path`, `script`, `storageState`) resolve against the file's folder.

```json
{
  "name": "login-demo",
  "title": "My app",
  "subtitle": "Start the server, log in, see the dashboard",
  "size": [1280, 720],
  "cwd": "/abs/path/to/project",
  "env": { "PATH": "/opt/node/bin:/usr/bin:/bin" },
  "sessions": { "server": { "title": "npm run dev" } },
  "scenes": [
    { "type": "terminal", "caption": "Start the dev server", "steps": [
      { "session": "server", "run": "npm run dev", "waitFor": "ready on", "timeout": 120 }
    ]},
    { "type": "browser", "caption": "Log in", "steps": [
      { "goto": "http://localhost:3000/login" },
      { "fill": { "label": "Email" }, "text": "demo@example.com" },
      { "fill": { "label": "Password" }, "text": "demo-password" },
      { "click": { "role": "button", "name": "Log in" } },
      { "waitFor": { "url": "/dashboard" } },
      { "screenshot": "dashboard.png", "pause": 2 }
    ]},
    { "type": "terminal", "caption": "The server logged the requests", "sessions": ["server"], "steps": [{ "pause": 2 }] }
  ]
}
```

## Top level

| Key                       | Default            | Meaning                                                                                   |
| ------------------------- | ------------------ | ----------------------------------------------------------------------------------------- |
| `scenes`                  | required           | Scenes in the order they play.                                                            |
| `name`                    | file name          | Name of the MP4 and of the default output folder `<name>-video/` beside the scenario.     |
| `title`, `subtitle`       |                    | Adds a title card before the first scene. `titleDuration` (seconds) defaults to 2.5.      |
| `size`                    | `[1280, 720]`      | Video size in pixels. Both must be even.                                                  |
| `fps`                     | 30                 | Frames per second of the output.                                                          |
| `cwd`, `env`              | current dir, none  | Working directory and extra variables for shells and desktop apps.                        |
| `sessions`                |                    | Per-shell settings: `{ "<name>": { "title", "cwd", "env", "rc", "cols", "rows" } }`.      |
| `typingDelay`             | 40                 | Milliseconds per typed character. Long commands are capped to about 2.5 s of typing.      |
| `maxIdle`                 | 1.5                | Seconds. Longer output gaps in terminal scenes are shortened to this.                     |
| `terminal.fontSize`       | 18, 15 or 13       | Terminal font size. The default depends on how many shells share the screen.              |
| `browser`                 |                    | `{ "viewport": [w, h], "device": "iPhone 15", "timezone", "locale", "colorScheme", "storageState", "ignoreHTTPSErrors" }`. A device or a viewport smaller than `size` is centered on a dark background. |
| `desktop.background`      |                    | Root window color for desktop scenes, needs `xsetroot`.                                    |

Every scene takes `caption` (a bar along the bottom of the video) and `hold` (seconds to linger after the last step, 1 by default).

## `terminal` scenes

`sessions` lists the shells shown side by side, at most 4. It defaults to the shells its steps name, or `["main"]`. A shell starts the first time a scene shows it, in `cwd`, and keeps running, background jobs included, until the run ends. A scene that shows an existing shell starts with everything it has printed so far.

Steps (each also takes `session` and an optional `pause` in seconds):

| Step                                     | Does                                                                                                                    |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `{ "run": "cmd" }`                       | Types the command, presses Enter, and waits for the prompt to return (`timeout` 600 s). Records the exit code. A non-zero code is a warning unless you set `expectExit`, which makes any other code fail the step. |
| `{ "run": "cmd", "waitFor": "regex" }`   | For servers and watchers: waits until the output after the command matches the regex (case-insensitive, `timeout` 180 s), then moves on while the command keeps running. |
| `{ "run": "cmd", "background": true }`   | Types and runs it without waiting.                                                                                      |
| `{ "type": "text" }`                     | Types text at typing speed into whatever runs in the shell (a REPL, a TUI, a prompt). No Enter: end the text with `\r`. |
| `{ "keys": "\\u0003" }`                  | Sends keys at once. Escapes: `\r` Enter, `\t`, `\e` Escape, `\C-c` Ctrl+C, `\u001b[A` arrow up, `\x7f` Backspace.      |
| `{ "waitFor": "regex" }`                 | Waits for output that arrives after this step starts. Add `"fromStart": true` to also match output printed earlier.      |
| `{ "waitForPrompt": true }`              | Waits for the shell prompt to return, for example after `\C-c` or after quitting a TUI.                                  |
| `{ "pause": 2 }`                         | Holds for 2 s at full length.                                                                                           |

To wait for what a `type` or `keys` step causes, put `waitFor` (or `waitForPrompt`) on that same step, for example `{ "keys": "i", "waitFor": "-- INSERT --" }`. The wait then watches from just before the keys are sent. A separate `waitFor` step that follows misses output that arrived before it started, and times out.

`scene.maxIdle` and `scene.speed` (for example 2 to play twice as fast) override the idle compression for one scene. Pauses always keep their full length.

## `browser` scenes

All browser scenes share one page, so cookies, logins and the current URL carry over from one browser scene to the next. Every step takes `timeout` (seconds, default 30) and `pause`.

A **target** is a Playwright selector string (`"#submit"`, `"text=Save"`, `"role=button[name='Save']"`) or an object: `{ "role": "button", "name": "Save" }`, `{ "label": "Email" }`, `{ "placeholder": "Search" }`, `{ "text": "Welcome" }`, `{ "testId": "x" }`, `{ "alt": "..." }`, `{ "title": "..." }` or `{ "selector": "css" }`. `exact` and `nth` apply to any of them. Without `nth`, the first match is used.

| Step                                        | Does                                                                                         |
| ------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `{ "goto": "url" }`                         | Opens the URL and waits for the load event and, briefly, for network idle.                   |
| `{ "click": target }`                       | Moves the visible cursor to the target, shows a ripple and clicks.                           |
| `{ "fill": target, "text": "..." }`         | Clears the field and types the text key by key.                                              |
| `{ "press": "Enter" }`                      | Presses a key or a chord (`"Control+A"`).                                                    |
| `{ "hover": target }`, `{ "check": target }`, `{ "select": target, "value": "x" }` | Hovers, checks a box, picks an option.                |
| `{ "waitFor": { "url": "/path" } }`         | Waits for that pathname, or for a URL containing the string when it does not start with `/`. `{ "urlMatches": "regex" }` also works. |
| `{ "waitFor": { "text": "Saved" } }`        | Waits for text to appear. A target works too, with `"state": "hidden"` to wait for it to go. |
| `{ "scroll": { "y": 600 } }` or `{ "scroll": target }` | Scrolls smoothly by pixels, or to an element.                                     |
| `{ "screenshot": "name.png", "fullPage": false }` | Saves a PNG to `<out>/screenshots/`.                                                   |
| `{ "eval": "js expression" }`               | Runs JavaScript in the page and stores the result in the report.                             |
| `{ "script": "./flow.mjs" }`                | For anything else: the module's default export gets `{ page, context, step, pointAt, outDir }`, where `page` is a Playwright page and `pointAt(locator)` moves the visible cursor. |

## `desktop` scenes

A desktop scene records a virtual X display (Xvfb, `size` pixels, no window manager, so windows open at the top left with no decorations). The display is shared by every desktop scene in the run.

| Step                                   | Does                                                          |
| -------------------------------------- | ------------------------------------------------------------- |
| `{ "launch": "shell command" }`        | Starts an app in the background with `DISPLAY` set.            |
| `{ "run": "shell command" }`           | Runs a command and waits for it to exit.                       |
| `{ "xdotool": ["type", "hello"] }`     | Runs `xdotool` with these arguments, for keyboard and mouse.   |
| `{ "pause": 3 }`                       | Records for 3 s.                                               |

To record a GUI browser rather than a headless page, launch Chromium in a desktop scene. `node -e "console.log(require('playwright').chromium.executablePath())"`, run in the skill folder, prints its path. Launch it with `--no-sandbox --no-first-run --user-data-dir=<temp dir> --window-position=0,0 --window-size=<w>,<h> <url>`.

## `title` and `image` scenes

- `{ "type": "title", "text": "Part 2", "subtitle": "Deploying", "duration": 2.5 }`
- `{ "type": "image", "path": "chart.png", "duration": 3 }` fits the image into the frame on a dark background.

## Output

`--out DIR`, or `<name>-video/` beside the scenario, receives:

- `<name>.mp4`, the video;
- `contact-sheet.png`, labelled frames from every scene;
- `screenshots/`, the browser screenshots, plus `failure.png` when a browser step fails;
- `report.json`, the same JSON the command prints: `ok`, `video`, `duration`, `scenes` (start and end of each in the video), `steps` (exit codes, timings), `warnings`, `failure` and `verification.checks`.

`--keep-work` keeps `DIR/work/`, the raw clips. It is also kept whenever `ok` is false.
