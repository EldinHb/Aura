/// <reference types="node" />
// Raw requests to the redirect listeners in tests.
import { connect, type Socket } from "node:net";

/** Sends `text` as is and resolves with the whole answer. */
export function raw(port: number, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = connect({ host: "127.0.0.1", port }, () => sock.write(Buffer.from(text, "latin1")));
    let out = "";
    sock.on("data", (c) => (out += c.toString("latin1")));
    sock.on("end", () => resolve(out));
    sock.on("error", reject);
  });
}

/** A connection that sends nothing, like a browser's pre-connection. */
export function idleConnection(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = connect({ host: "127.0.0.1", port }, () => resolve(s));
    s.on("error", reject);
  });
}
