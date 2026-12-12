const fs = require("node:fs");
const { StringDecoder } = require("node:string_decoder");
const { budgetError } = require("./message-budget");

const sameFile = (left, right) =>
  ["dev", "ino", "size", "mtimeMs", "ctimeMs"].every((key) => left[key] === right[key]);

function scanBoundedFile(filePath, limit, consume) {
  const fd = fs.openSync(filePath, "r");
  try {
    const before = fs.fstatSync(fd);
    if (before.size > limit * 3) throw budgetError(filePath);
    const decoder = new StringDecoder("utf8");
    const buffer = Buffer.allocUnsafe(65536);
    let units = 0,
      bytes = 0;
    const accept = (text) => {
      units += text.length;
      if (units > limit) throw budgetError(filePath);
      consume(text);
    };
    for (let count; (count = fs.readSync(fd, buffer, 0, buffer.length, null));) {
      bytes += count;
      if (bytes > before.size) throw new Error(`Source changed while reading ${filePath}.`);
      accept(decoder.write(buffer.subarray(0, count)));
    }
    accept(decoder.end());
    if (!sameFile(before, fs.fstatSync(fd)) || !sameFile(before, fs.statSync(filePath)))
      throw new Error(`Source changed while reading ${filePath}.`);
    return { stat: before, realPath: fs.realpathSync(filePath) };
  } finally {
    fs.closeSync(fd);
  }
}

function readBoundedFile(filePath, limit) {
  const parts = [];
  const source = scanBoundedFile(filePath, limit, (text) => parts.push(text));
  return { ...source, text: parts.join("") };
}

// Each publication attempt must validate the original bytes decoded as UTF-8.
// Compare as we read so retries never build a second full source string.
function verifyBoundedFile(filePath, limit, snapshot) {
  const changed = new Error("Source changed during formatting; no changes were written.");
  let offset = 0;
  const current = scanBoundedFile(filePath, limit, (chunk) => {
    if (!snapshot.text.startsWith(chunk, offset)) throw changed;
    offset += chunk.length;
  });
  if (
    offset !== snapshot.text.length ||
    current.realPath !== snapshot.realPath ||
    !sameFile(current.stat, snapshot.stat)
  )
    throw changed;
}

module.exports = { readBoundedFile, verifyBoundedFile };
