# widgets

**A trial: one more window, `Widgets`, in the T3 Code desktop app. It shows whether live data from your server reaches the desktop, by two different ways.**

Unofficial. This plugin is not affiliated with, endorsed by, or maintained by T3 Tools, Inc. It changes only a copy of the interface of your own installed app, never the app itself, and it uses no T3 Code logo.

The plugin has no command and no skill for agents, so there is nothing to enable on the server. You run one file on the computer with the desktop app: [`desktop/t3-widgets.mjs`](desktop/t3-widgets.mjs).

## Requirements

- T3 Code desktop 0.1.18, on Windows or macOS
- Node.js 20 or later on that computer

## Install

1. Download `t3-widgets.mjs` to the computer with the desktop app and run it there:

       node t3-widgets.mjs install

   It copies the interface out of the installed app into the folder `t3-widgets-frontend` in your home folder, adds its script to that copy, and prints the folder.

2. In T3 Code choose **View → Use Custom Frontend…**, enter the printed folder and confirm. On Windows, press Alt to show the menu.

T3 Code warns that a custom frontend runs with the app's permissions. That holds for this one too: read the file first if you want to know what it does.

| Option | Meaning |
| --- | --- |
| `--app <path>` | The installed app, when it is not at its default place: the folder with `resources/server.asar` on Windows, the `.app` bundle on macOS. |
| `--out <folder>` | The folder to write. It must be empty, missing, or made by this command. |
| `--probe-port <port>` | The server port that the `Port forward` row asks for; 3773 by default. |

**After each update of T3 Code, run the command again.** The copy does not update itself; the window says when the app and the copy differ.

## The window

The `Widgets` button is next to `Usage` at the bottom of the sidebar. If you have hidden `Usage` there, `Widgets` is not shown either. For each environment the app is connected to, the window has two rows. They are refreshed every 10 seconds while it is open.

- **File read** sends two requests over the connection the app already has: one lists the folder `~/.t3-bridge/data/local-sandbox/runs` on the server, the other asks T3 Code for the server's own figures (`server.getHostResources`). The script sends no other request to the server and reads no other path there. The row shows `OK` with the number of sandbox records, the CPU use and the free memory, `t3-bridge not found` when the folder does not exist, or the error.
- **Port forward** asks the app to forward the probe port of the server to this computer and requests `/` there over HTTP. The row shows `OK` with the HTTP status, or why it failed. The forward ends when you close the window.

T3 Code refuses to forward the port on which it is itself reached. With the default port 3773 the row therefore shows that refusal, as `no HTTP answer through the forwarded port`, even where forwarding works. To test forwarding, run the install command with `--probe-port` and the port of another web service on the server.

The script does not store, log or send credentials.

## Remove

Choose **View → Restore Bundled Frontend** in T3 Code, then delete the folder.
