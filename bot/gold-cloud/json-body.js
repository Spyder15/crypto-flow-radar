export async function boundedJson(response, limit) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("empty response");
  const decoder = new TextDecoder();
  let length = 0, text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel();
        throw new Error("response too large");
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    reader.releaseLock();
  }
}
