# Chrome Fleet Control

Run a fleet of Chrome or Chromium instances on one machine and drive them from a
browser: isolated profiles, a live view you can click and type into, and the
DevTools panels you already use — Network, Console, Storage — over the wire.
Everything the dashboard does, a key-protected REST API does too.

![Dashboard with three instances](docs/img/dashboard.webp)

## Run it

```bash
./run.sh
```

The first run copies `.env.example` to `.env`, checks Node, a browser, `socat`
and friends through `prep.sh`, installs dependencies, and serves the dashboard on
**http://localhost:3000**.

Set at least this in `.env` before anything else can reach it:

```bash
CHROME_FLEET_USERNAME=admin      # dashboard login (Basic Auth)
CHROME_FLEET_PASSWORD=change-me
PORT=3000
RUN_IN_SCREEN=false              # true: start detached, reattach with `screen -r $SESSION_NAME`
```

That is the whole setup. `./docker.sh` runs the same thing in a container with a
browser already inside. Browser binaries, every `.env` knob, Xvfb and air-gapped
installs: **[docs/INSTALL.md](docs/INSTALL.md)**.

## What you get

### Live control of any tab

![Live control of a tab](docs/img/live-control.webp)

Continuous streaming from 10 fps up to Max, with full mouse (click, drag, scroll,
right-click) and keyboard input, including Ctrl/Cmd shortcuts. The page is given
the shape of the panel watching it, so no black band opens under it. Back,
forward, reload, and an address bar that follows the page wherever it navigates
itself.

### Web and mobile preview

![Mobile preview of the same tab](docs/img/device-preview.webp)

One switch sets viewport, user agent, Client Hints and touch together from a
device preset, so the site serves its real mobile build rather than its desktop
one squeezed narrow.

### Network panel

![Network panel listing requests](docs/img/network.webp)

Requests as they happen, with status, type, size, timing and filters.

![One request, with headers and body](docs/img/network-request.webp)

Click a row for the request and response headers (`set-cookie` included), the
payload and the response body — copy buttons on both, copy-as-curl in the
header, next/previous (or the arrow keys) to walk the list, Escape to close.

### Console panel

![Console panel with page logs and an expression](docs/img/console.webp)

What the page logged, with its objects described rather than printed as
`[object Object]`; uncaught exceptions with their stacks; and the warnings the
browser itself raises (CSP, blocked content, deprecations) that never go through
`console` at all. Type at the prompt to run an expression in the page, with the
DevTools command line API (`$`, `$$`, `$0`, `copy`), promises awaited, and
history on the up arrow.

### Storage panel

![Storage panel showing cookies and their flags](docs/img/storage.webp)

`localStorage`, `sessionStorage` and cookies for the tab's origin, read from the
browser side — so `httpOnly` cookie values are visible and a page cannot hide
anything. Click a row to open the value in an editor, re-indent JSON, add or
delete an item, or empty an area behind a confirmation that names it.

### Carry a session between instances

![Copy storage sheet](docs/img/session-copy.webp)

Sign in once, copy `localStorage`, `sessionStorage` and the cookies together.

![Paste storage sheet](docs/img/session-paste.webp)

Paste them into the next instance instead of signing in again. Cookies keep the
flags they were copied with, so an `httpOnly`, `Secure` session cookie arrives as
one. The box says what it parsed before it writes anything, and says so plainly
when the bundle came from a different origin than the tab is on.

### Per-instance settings

![Edit instance dialog](docs/img/edit-instance.webp)

Launch mode (`GUI`, `Headless via Xvfb`, `Native Chrome Headless`), extra Chrome
switches per instance (`--proxy-server`, `--lang`, anything else — quotes are
handled, switches the server manages are refused), and `socat` port forwarding
you can turn on and off while the instance is stopped.

### REST API

![The built-in API docs](docs/img/rest-docs.webp)

Everything above over HTTP: instances, tabs, navigation, the loaded DOM,
`evaluate`, screenshots, PDF, device emulation, network, console, storage,
cookies, input, and a CDP reverse proxy so Puppeteer or Playwright can attach
through the API key instead of an open DevTools port.

Turn it on in **Configuration → REST API**, generate a key, and call it:

```bash
curl -H "X-API-Key: $KEY" http://127.0.0.1:3000/rest/instances
```

Browsable contract with a **Try** button on every operation at `/rest/docs`,
OpenAPI 3.1 at `/rest/openapi.json`, worked examples in
**[docs/REST-API.md](docs/REST-API.md)**.

## Also in the box

- Import a session from **files or a pasted blob** — cookie exports,
  `localStorage` dumps, or a mix, with the target site worked out for you
- Export the profile's cookies back out, or import them into a running browser
- **Inspect the loaded HTML**: the DOM after JavaScript has run, not the raw
  server response — view, copy or download it
- Export a page to **PDF**, or the viewport to JPEG
- Copy and paste across the wire, with a fallback box for the plain-HTTP LAN case
  where browsers refuse clipboard access
- Bulk **Start All / Stop All**, instant search, live uptime and tab count per card
- Per-instance logs (`manager.log` and the browser's own `chrome.log`)
- Server page for CPU, memory, disk, uptime and network interfaces
- Closing the last tab never stops an instance — a replacement blank tab opens first

## Authentication

The dashboard and the legacy `/api/*` endpoints use Basic Auth with
`CHROME_FLEET_USERNAME` / `CHROME_FLEET_PASSWORD`. The REST API under `/rest/*`
is off until you enable it in the dashboard, and then takes
`X-API-Key: <key>` or `Authorization: Bearer <key>`. While it is off, every
`/rest/*` path answers 404.
