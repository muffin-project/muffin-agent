// Finish reading an actual HTTP body, then let the monotonic deadline pass
// while the recall timer is unable to run in this process.
const readJson = Response.prototype.json;
Response.prototype.json = async function () {
  const data = await readJson.call(this);
  if (this.headers.get('x-fixture-stall') === 'yes') {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_350);
  }
  return data;
};

const readText = Response.prototype.text;
Response.prototype.text = async function () {
  const data = await readText.call(this);
  if (data.includes('stall-cli-rerank')) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_350);
  }
  return data;
};
