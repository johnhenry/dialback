/**
 * Whether `new Request(url, { body: stream })` keeps the stream as the body.
 * Firefox does not support it: it turns the stream into the text
 * "[object ReadableStream]" and, as for any text body, sets a Content-Type.
 * @returns {boolean}
 */
const supportsRequestStreams = () => {
  try {
    const { headers } = new Request("http://localhost/", {
      method: "POST",
      body: new ReadableStream(),
      duplex: "half",
    });
    return !headers.has("content-type");
  } catch {
    return false;
  }
};

export { supportsRequestStreams };
export default supportsRequestStreams;
