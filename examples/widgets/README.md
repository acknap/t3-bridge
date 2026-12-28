# widgets

**Pages of your plugins in the T3 Code desktop app: every plugin that is enabled on the connected server and ships a page gets its own button next to `Usage`, which opens the page with live data from the server.**

Unofficial. This plugin is not affiliated with, endorsed by, or maintained by T3 Tools, Inc. It changes only a copy of the interface of your own installed app, never the app itself, and it uses no T3 Code logo.

You install it on the computer with the desktop app, not on the server: a page is shown when *its* plugin is enabled on the server, and `widgets` itself does not need to be enabled there. The whole program is one file without dependencies, [`desktop/t3-widgets.mjs`](desktop/t3-widgets.mjs).

## Requirements

- T3 Code desktop 0.1.18 or later, on Windows or macOS
- Node.js 20 or later on that computer
- a server with T3 Code 0.1.15 or later, and the bridge in its default home `~/.t3-bridge`

## Install

1. Paste one line on the computer with the desktop app.

   Windows, in PowerShell:

       irm https://raw.githubusercontent.com/acknap/t3-bridge/main/examples/widgets/desktop/t3-widgets.mjs -OutFile "$env:TEMP\t3-widgets.mjs"; node "$env:TEMP\t3-widgets.mjs" install

   macOS, in Terminal:

       curl -fsSL https://raw.githubusercontent.com/acknap/t3-bridge/main/examples/widgets/desktop/t3-widgets.mjs -o /tmp/t3-widgets.mjs && node /tmp/t3-widgets.mjs install

   It copies the interface out of the installed app into the folder `t3-widgets-frontend` in your home folder, adds its script to that copy, sets up the [background task](#the-background-task), and prints the folder and whether the task works.

2. In T3 Code choose **View → Use Custom Frontend…**, enter the printed folder and confirm. On Windows, press Alt to show the menu.

T3 Code warns that a custom frontend runs with the app's permissions. That holds for this one too: read the file first if you want to know what it does.

| Option of `install` | Meaning |
| --- | --- |
| `--app <path>` | The installed app, when it is not at its default place: the folder with `resources/server.asar` on Windows, the `.app` bundle on macOS. |
| `--out <folder>` | The folder to write. It must be empty, missing, or made by this command. |

To get a new version of `widgets`, paste the line again. It keeps no earlier option: add `--app` or `--out` again if you used them.

## The background task

A custom frontend is a copy, so an update of T3 Code leaves it behind. The background task repairs that: at every login and every 30 minutes it compares the version of the installed app with the version the folder was made from, and rebuilds the folder when they differ or when its `index.html` is missing. Otherwise it changes nothing. It never uses the network, needs no administrator rights and shows no window.

- On Windows it is a scheduled task named `T3 Widgets`.
- On macOS it is the launch agent `~/Library/LaunchAgents/t3-widgets.plist`. macOS shows a notice that a background item was added, and lists it in System Settings as `node` or under the name of whoever signed Node.js. No command-line program can prevent that notice.
- On Linux no task is set up; run `refresh` yourself.

It runs a copy of the program, which `install` keeps in `~/.t3-widgets` with the options you gave, and the Node.js that ran `install`. If you move or remove that Node.js, for example with a version manager, paste the install line again.

`install` starts the task once and prints `Background refresh: works`, or `Background refresh: failed:` with the reason. The folder is ready to use in both cases.

    node "$HOME/.t3-widgets/t3-widgets.mjs" status

(the same line in PowerShell and in Terminal) prints the folder, the app version it was made from, the installed app version, and whether the background task exists. `refresh` in place of `status` does by hand what the task does.

## The window

The buttons stand next to `Usage` at the bottom of the sidebar. If you have hidden `Usage` there, they are not shown either. The window shows the page once for each connected environment that has it. Everything is read again every 10 seconds while a window is open; new, changed and disabled pages are noticed within about a minute otherwise.

`Details`, at the bottom of the window, shows the versions, each file that was read with the time and the result, and an isolation check: a page that tries to break out in four ways and prints `blocked` or `REACHABLE` for each.

The script reads only the files named below, over the connection the app already has, and asks T3 Code for the server's own figures (`server.getHostResources`). It sends no other request to the server, and does not store, log or send credentials.

## Remove

1. In T3 Code choose **View → Restore Bundled Frontend**.
2. Run `node "$HOME/.t3-widgets/t3-widgets.mjs" uninstall`. It removes the background task and `~/.t3-widgets`.
3. Delete the folder `t3-widgets-frontend`, or the one you gave with `--out`.

## Make a page for your plugin

Put a folder `page/` in your plugin, with two files. `t3-bridge enable` installs them with the rest.

**`page/page.json`**

    {"version": 1, "label": "Example", "icon": "clock", "data": ["status.json"]}

| Field | Meaning |
| --- | --- |
| `version` | Always `1`. |
| `label` | The name of the button and the title of the window, 1 to 24 characters. |
| `icon` | `box`, `chart`, `clock`, `list` or `server`. Any other value means `box`. |
| `data` | At most 8 names of data files. A name is a relative path without `..` that does not start with `/` or `~`. |

A `page.json` that breaks these rules gives no button; `Details` in the window of another page says why.

**`page/page.html`** is one HTML document of at most 256 KiB, with its styles and scripts inline.

**The data files** are JSON files of at most 1 MiB each, which your plugin writes on the server into `~/.t3-bridge/data/<plugin id>/page/`. Write a file under another name first and rename it, so that nobody reads half of it.

The page gets its data as `message` events: one when it has loaded, and one after each read, about every 10 seconds. The `data` of the event is:

    {
      "version": 1,
      "now": 1798480000000,
      "environment": {"label": "Server"},
      "host": {"cpuCount": 8, "availableMemoryBytes": 6269415424, …},
      "data": {"status.json": {…}}
    }

`now` is the computer's time in milliseconds. `host` is the reply of `server.getHostResources`, or `null`. In `data`, a file that is missing or cannot be read is `null`.

The page also gets the app's current colours and fonts as CSS variables, so that it follows the light and the dark theme. Give each one a fallback:

`--background` `--foreground` `--card` `--card-foreground` `--popover` `--popover-foreground` `--primary` `--primary-foreground` `--secondary` `--secondary-foreground` `--muted` `--muted-foreground` `--accent` `--accent-foreground` `--border` `--input` `--ring` `--destructive` `--success` `--warning` `--info` `--radius` `--font-sans` `--font-mono`

A complete `page.html`:

    <!doctype html>
    <meta charset="utf-8">
    <style>
      body { margin: 0; font: 14px/1.5 var(--font-sans, sans-serif); color: var(--foreground, #111); }
      p { padding: 12px; border: 1px solid var(--border, #ccc); border-radius: var(--radius, 8px); }
    </style>
    <p id="text">Waiting for data…</p>
    <script>
      addEventListener("message", ({ data }) => {
        const status = data.data["status.json"];
        document.getElementById("text").textContent = status ? "Jobs waiting: " + status.waiting : "No status yet";
      });
    </script>

**What a page cannot do.** It runs in two nested frames without an origin of its own and under a policy that forbids requests. It cannot reach the app or its desktop bridge, read the app's storage or cookies, load anything from outside, or navigate away. It only shows: nothing it does or sends reaches the server, and the script acts on no message from it. When the theme or `page.html` changes, the page is loaded anew, so keep no state in it.

One gap is known: browsers put WebRTC under no such policy, so a page made for it could still send data out through `RTCPeerConnection`. Enable only plugins you trust, as always.
