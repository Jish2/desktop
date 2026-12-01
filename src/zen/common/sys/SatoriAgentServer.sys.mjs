// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  AsyncShutdown: "resource://gre/modules/AsyncShutdown.sys.mjs",
  NetUtil: "resource://gre/modules/NetUtil.sys.mjs",
  runAgentCommand: "resource:///modules/zen/agent/SatoriAgentCommands.sys.mjs",
  clearTimeout: "resource://gre/modules/Timer.sys.mjs",
  setTimeout: "resource://gre/modules/Timer.sys.mjs",
});

const PREF = "zen.satori.agent.enabled";
const ENDPOINT = "satori-agent.json";
const HOST = "127.0.0.1";
const MAX_HEADERS = 8192;
const MAX_BODY = 16384;
const MAX_CONNECTIONS = 8;
const REQUEST_TIMEOUT = 5000;

function authorized(value, token) {
  const expected = `Bearer ${token}`;
  if (value?.length !== expected.length) {
    return false;
  }
  let difference = 0;
  for (let i = 0; i < expected.length; i++) {
    difference |= expected.charCodeAt(i) ^ value.charCodeAt(i);
  }
  return difference === 0;
}

/** One bounded HTTP/1.1 request per connection. No chunking or keep-alive. */
class AgentRequest {
  #input;
  #reader;
  #timer;
  #bytes = "";
  #length = null;
  #closed = false;

  QueryInterface = ChromeUtils.generateQI(["nsIInputStreamCallback"]);

  constructor(listener, transport) {
    this.listener = listener;
    this.transport = transport;
  }

  start() {
    this.#input = this.transport.openInputStream(0, 0, 0);
    this.#reader = Cc["@mozilla.org/scriptableinputstream;1"].createInstance(
      Ci.nsIScriptableInputStream
    );
    this.#reader.init(this.#input);
    this.#timer = lazy.setTimeout(() => this.close(), REQUEST_TIMEOUT);
    this.#wait();
  }

  #wait() {
    this.#input
      .QueryInterface(Ci.nsIAsyncInputStream)
      .asyncWait(this, 0, 0, Services.tm.mainThread);
  }

  close(status = Cr.NS_BINDING_ABORTED) {
    if (!this.#closed) {
      this.#closed = true;
      lazy.clearTimeout(this.#timer);
      this.listener.requests.delete(this);
      this.transport.close(status);
    }
  }

  #reply(status, payload) {
    if (this.#closed) {
      return;
    }
    lazy.clearTimeout(this.#timer);
    this.#timer = lazy.setTimeout(() => this.close(), REQUEST_TIMEOUT);
    try {
      const data = JSON.stringify(payload);
      const size = new TextEncoder().encode(data).length;
      const source = Cc["@mozilla.org/io/string-input-stream;1"].createInstance(
        Ci.nsIStringInputStream
      );
      source.setUTF8Data(
        `HTTP/1.1 ${status}\r\nContent-Type: application/json\r\n` +
          `Content-Length: ${size}\r\nConnection: close\r\n` +
          `Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n\r\n${data}`
      );
      lazy.NetUtil.asyncCopy(
        source,
        this.transport.openOutputStream(Ci.nsITransport.OPEN_UNBUFFERED, 0, 0),
        result => this.close(result)
      );
    } catch {
      this.close();
    }
  }

  #reject(status, error) {
    this.#reply(status, { error });
  }

  #parseHeaders(block) {
    const [request, ...lines] = block.split("\r\n");
    if (request !== "POST /cmd HTTP/1.1") {
      this.#reject("400 Bad Request", "Expected POST /cmd over HTTP/1.1.");
      return false;
    }
    const headers = new Map();
    for (const line of lines) {
      const field = /^([\w!#$%&'*+.^`|~-]+):([\t\x20-\x7e]*)$/.exec(line);
      const key = field?.[1].toLowerCase();
      if (!key || headers.has(key)) {
        this.#reject("400 Bad Request", "Invalid or duplicate HTTP header.");
        return false;
      }
      headers.set(key, field[2].trim());
    }
    if (
      headers.get("host") !== `${HOST}:${this.listener.socket.port}` ||
      headers.has("origin") ||
      headers.has("sec-fetch-site")
    ) {
      this.#reject(
        "403 Forbidden",
        "Only direct local CLI requests are accepted."
      );
      return false;
    }
    if (!authorized(headers.get("authorization"), this.listener.token)) {
      this.#reject("401 Unauthorized", "Missing or invalid agent token.");
      return false;
    }
    const length = headers.get("content-length");
    if (
      headers.has("transfer-encoding") ||
      headers.get("content-type") !== "application/json" ||
      !/^[1-9]\d*$/.test(length ?? "")
    ) {
      this.#reject("400 Bad Request", "Expected a length-delimited JSON body.");
      return false;
    }
    if (Number(length) > MAX_BODY) {
      this.#reject("413 Content Too Large", "Request body is too large.");
      return false;
    }
    this.#length = Number(length);
    return true;
  }

  onInputStreamReady(stream) {
    if (this.#closed) {
      return;
    }
    try {
      const limit = this.#length ?? MAX_HEADERS + MAX_BODY;
      this.#bytes += this.#reader.readBytes(
        Math.min(stream.available(), limit - this.#bytes.length + 1)
      );
      if (this.#length === null) {
        const split = this.#bytes.indexOf("\r\n\r\n");
        if (
          split > MAX_HEADERS ||
          (split < 0 && this.#bytes.length > MAX_HEADERS)
        ) {
          this.#reject(
            "431 Request Header Fields Too Large",
            "Request headers are too large."
          );
          return;
        }
        if (split < 0) {
          this.#wait();
          return;
        }
        if (!this.#parseHeaders(this.#bytes.slice(0, split))) {
          return;
        }
        this.#bytes = this.#bytes.slice(split + 4);
      }
      if (this.#bytes.length < this.#length) {
        this.#wait();
      } else if (this.#bytes.length > this.#length) {
        this.#reject("400 Bad Request", "Unexpected data after request body.");
      } else {
        this.#execute();
      }
    } catch {
      this.close();
    }
  }

  async #execute() {
    let data;
    try {
      const bytes = Uint8Array.from(this.#bytes, char => char.charCodeAt(0));
      data = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes)
      );
    } catch {
      this.#reject("400 Bad Request", "Invalid UTF-8 JSON.");
      return;
    }
    if (this.listener.busy) {
      this.#reject(
        "409 Conflict",
        "Another Satori agent command is in progress."
      );
      return;
    }
    const checkActive = () => {
      if (this.#closed || this.listener.stopped) {
        throw new DOMException(
          "Agent request is no longer active.",
          "AbortError"
        );
      }
    };
    this.listener.busy = true;
    try {
      checkActive();
      const result = await lazy.runAgentCommand(data, checkActive);
      this.#reply("200 OK", { result });
    } catch (error) {
      if (error.name === "SatoriAgentError") {
        this.#reject("400 Bad Request", error.message);
      } else if (error.name !== "AbortError") {
        console.error("Satori agent command failed", error);
        this.#reject(
          "500 Internal Server Error",
          "Satori could not complete the command. List tabs before retrying."
        );
      }
    } finally {
      this.listener.busy = false;
    }
  }
}

class AgentListener {
  requests = new Set();
  stopped = false;
  busy = false;

  QueryInterface = ChromeUtils.generateQI(["nsIServerSocketListener"]);

  constructor() {
    this.token = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte =>
      byte.toString(16).padStart(2, "0")
    ).join("");
    this.socket = Cc["@mozilla.org/network/server-socket;1"].createInstance(
      Ci.nsIServerSocket
    );
    // LoopbackOnly here uses IPv4 127.0.0.1, not ::1.
    this.socket.initSpecialConnection(
      -1,
      Ci.nsIServerSocket.LoopbackOnly | Ci.nsIServerSocket.KeepWhenOffline,
      MAX_CONNECTIONS
    );
  }

  onSocketAccepted(_socket, transport) {
    if (this.stopped || this.requests.size >= MAX_CONNECTIONS) {
      transport.close(Cr.NS_BINDING_ABORTED);
      return;
    }
    const request = new AgentRequest(this, transport);
    this.requests.add(request);
    try {
      request.start();
    } catch {
      request.close();
    }
  }

  onStopListening() {
    this.stop();
  }

  stop() {
    if (!this.stopped) {
      this.stopped = true;
      this.socket.close();
      for (const request of this.requests) {
        request.close();
      }
    }
  }
}

class AgentServer {
  #initialized = false;
  #quitting = false;
  #listener = null;
  #update = Promise.resolve();

  init() {
    if (this.#initialized) {
      return;
    }
    this.#initialized = true;
    Services.prefs.addObserver(PREF, this);
    Services.obs.addObserver(this, "quit-application-granted");
    lazy.AsyncShutdown.profileBeforeChange.addBlocker(
      "Satori agent: remove local endpoint",
      () => this.#update
    );
    this.#refresh();
  }

  observe(_subject, topic) {
    if (topic === "quit-application-granted") {
      this.#quitting = true;
      Services.prefs.removeObserver(PREF, this);
      Services.obs.removeObserver(this, topic);
    }
    this.#refresh();
  }

  get #enabled() {
    return !this.#quitting && Services.prefs.getBoolPref(PREF, false);
  }

  #refresh() {
    if (!this.#enabled && this.#listener) {
      // Revoke access immediately; file cleanup is serialized separately.
      this.#listener.stop();
      this.#listener = null;
    }
    this.#update = this.#update
      .then(() => this.#reconcile())
      .catch(error => {
        console.error("Could not update the Satori agent listener", error);
      });
  }

  async #reconcile() {
    const profile = PathUtils.profileDir;
    const path = PathUtils.join(profile, ENDPOINT);
    if (!this.#enabled) {
      await IOUtils.remove(path, { ignoreAbsent: true });
      return;
    }
    if (this.#listener && !this.#listener.stopped) {
      return;
    }
    const listener = new AgentListener();
    this.#listener = listener;
    let temporary;
    try {
      temporary = await IOUtils.createUniqueFile(
        profile,
        `${ENDPOINT}.tmp`,
        0o600
      );
      await IOUtils.setPermissions(temporary, 0o600, false);
      await IOUtils.writeJSON(
        temporary,
        {
          version: 1,
          port: listener.socket.port,
          token: listener.token,
          pid: Services.appinfo.processID,
        },
        { mode: "overwrite" }
      );
      if (this.#enabled && !listener.stopped) {
        listener.socket.asyncListen(listener);
        await IOUtils.move(temporary, path);
        temporary = null;
      }
    } catch (error) {
      listener.stop();
      throw error;
    } finally {
      if (temporary) {
        await IOUtils.remove(temporary, { ignoreAbsent: true });
      }
    }
  }
}

export const SatoriAgentServer = new AgentServer();
