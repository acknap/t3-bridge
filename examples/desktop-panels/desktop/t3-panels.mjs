#!/usr/bin/env node
// Adds a "Panels" window to a copy of the T3 Code desktop app's own interface. Unofficial, not affiliated with T3 Code.
// One file without dependencies, for Node.js 20 or later:  node t3-panels.mjs install
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";

const clientFolder = "apps/server/dist/client/";

/** Reads `length` bytes at `position`, or as many as the file holds. */
function readAt(file, length, position) {
  const buffer = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const count = readSync(file, buffer, done, length - done, position + done);
    if (count === 0) break;
    done += count;
  }
  return buffer.subarray(0, done);
}

/**
 * Opens an asar archive: `files` maps each path to its place, `read` returns one file's bytes.
 * The archive is two length-prefixed "pickles", the second holding a JSON tree, then the files' bytes.
 */
export function openArchive(archive) {
  const damaged = reason => new Error(archive + ": not a complete asar archive (" + reason + ")");
  const reading = use => {
    const file = openSync(archive, "r");
    try { return use(file); } finally { closeSync(file); }
  };
  return reading(file => {
    const size = fstatSync(file).size;
    const lengths = readAt(file, 16, 0);
    if (lengths.length < 16) throw damaged("it ends too early");
    const start = 8 + lengths.readUInt32LE(4);
    const headerLength = lengths.readUInt32LE(12);
    if (start > size || 16 + headerLength > start) throw damaged("it ends inside its file list");
    let header;
    try { header = JSON.parse(readAt(file, headerLength, 16).toString("utf8")); }
    catch { throw damaged("its file list is unreadable"); }
    const files = new Map();
    const walk = (folder, prefix) => {
      for (const [name, entry] of Object.entries(folder.files)) {
        const path = prefix + name;
        if (entry.files) walk(entry, path + "/");
        if (entry.files || entry.link !== undefined) continue;
        const position = entry.unpacked ? undefined : start + Number(entry.offset);
        if (position !== undefined && !(position + entry.size <= size)) throw damaged("it ends before the end of " + path);
        files.set(path, { size: entry.size, position });
      }
    };
    if (!header?.files) throw damaged("it has no file list");
    walk(header, "");
    const read = path => {
      const { size: length, position } = files.get(path);
      if (position === undefined) return readFileSync(join(archive + ".unpacked", ...path.split("/")));
      return reading(opened => readAt(opened, length, position));
    };
    return { files, read };
  });
}
