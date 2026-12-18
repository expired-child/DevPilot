import { parsePreview } from './file-preview-highlight';

self.onmessage = ({ data }: MessageEvent<{ fileName: string; text: string }>) => {
  let tokens: Uint16Array;
  try {
    tokens = parsePreview(data.fileName, data.text);
  } catch {
    tokens = new Uint16Array();
  }
  self.postMessage(tokens, { transfer: [tokens.buffer] });
};
