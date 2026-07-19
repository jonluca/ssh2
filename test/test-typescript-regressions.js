"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { SFTP, STATUS_CODE } = require("../dist/lib/protocol/SFTP.js");

function makeSFTP(protocol = {}) {
  return new SFTP(
    {
      _protocol: {
        _remoteIdentRaw: "",
        channelData() {},
        channelClose() {},
        ...protocol,
      },
    },
    {
      type: "session",
      incoming: {
        id: 1,
        window: 1 << 20,
        packetSize: 1 << 20,
        state: "open",
      },
      outgoing: {
        id: 2,
        window: 1 << 20,
        packetSize: 1 << 20,
        state: "open",
      },
    },
    {}
  );
}

async function testAppendFileFallback() {
  const sftp = makeSFTP();
  const handle = Buffer.from("handle");
  sftp.open = (path_, flags, mode, cb) => cb(undefined, handle);
  sftp.fstat = (handle_, cb) => cb(new Error("unsupported"));
  sftp.stat = (path_, cb) => cb(undefined, { size: 7 });
  sftp.close = (handle_, cb) => cb();
  sftp.write = (handle_, buf, off, len, position, cb) => {
    assert.strictEqual(position, 7);
    cb(undefined, len);
  };

  await new Promise((resolve, reject) => {
    sftp.appendFile("/remote", "x", (err) => (err ? reject(err) : resolve()));
  });
}

async function testFastGetFallback() {
  const sftp = makeSFTP();
  const handle = Buffer.from("handle");
  const data = Buffer.from("abc");
  sftp.open = (path_, flags, cb) => cb(undefined, handle);
  sftp.fstat = (handle_, cb) => cb(new Error("unsupported"));
  sftp.stat = (path_, cb) => cb(undefined, { size: data.length });
  sftp.read = (handle_, buf, off, len, position, cb) => {
    data.copy(buf, off, position, position + len);
    cb(undefined, len, buf, position);
  };
  sftp.close = (handle_, cb) => cb();

  const localPath = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "ssh2-fast-get-")),
    "file"
  );
  await new Promise((resolve, reject) => {
    sftp.fastGet("/remote", localPath, (err) =>
      err ? reject(err) : resolve()
    );
  });
  assert.deepStrictEqual(fs.readFileSync(localPath), data);
}

async function testAppendStreamFallback() {
  const sftp = makeSFTP();
  const handle = Buffer.from("handle");
  sftp.open = (path_, flags, mode, cb) => cb(undefined, handle);
  sftp.fchmod = (handle_, mode, cb) => cb();
  sftp.fstat = (handle_, cb) => cb(new Error("unsupported"));
  sftp.stat = (path_, cb) => cb(undefined, { size: 11 });
  sftp.close = (handle_, cb) => cb();
  sftp.write = (handle_, buf, off, len, position, cb) => {
    assert.strictEqual(position, 11);
    cb(undefined, len);
  };

  await new Promise((resolve, reject) => {
    const stream = sftp.createWriteStream("/remote", {
      flags: "a",
      autoClose: false,
    });
    stream.on("error", reject);
    stream.on("finish", resolve);
    stream.end(Buffer.from("x"));
  });
}

async function testRejectedLimitsStillBecomesReady() {
  const outbound = [];
  const sftp = makeSFTP({
    channelData: (id, data) => outbound.push(Buffer.from(data)),
  });
  const ready = new Promise((resolve) => sftp.once("ready", resolve));

  const encodeString = (value) => {
    const data = Buffer.from(value);
    const result = Buffer.alloc(4 + data.length);
    result.writeUInt32BE(data.length);
    data.copy(result, 4);
    return result;
  };
  const versionPayload = Buffer.concat([
    Buffer.from([2, 0, 0, 0, 3]),
    encodeString("limits@openssh.com"),
    encodeString("1"),
  ]);
  const versionPacket = Buffer.concat([Buffer.alloc(4), versionPayload]);
  versionPacket.writeUInt32BE(versionPayload.length);
  sftp.push(versionPacket);
  assert.strictEqual(outbound.length, 1);

  const statusPacket = Buffer.alloc(17);
  statusPacket.writeUInt32BE(13, 0);
  statusPacket[4] = 101;
  statusPacket.writeUInt32BE(0, 5);
  statusPacket.writeUInt32BE(STATUS_CODE.OP_UNSUPPORTED, 9);
  statusPacket.writeUInt32BE(0, 13);
  sftp.push(statusPacket);

  await ready;
}

async function main() {
  const handlers = require("../dist/lib/protocol/handlers.js").default;
  assert.strictEqual(typeof handlers[20], "function");

  await testAppendFileFallback();
  await testFastGetFallback();
  await testAppendStreamFallback();
  await testRejectedLimitsStillBecomesReady();
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
