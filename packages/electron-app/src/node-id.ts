/**
 * Node ids are z-base-32 everywhere in this template, as the React Native bridge
 * writes them. The desktop module uses RFC 4648 base32 for the same 32 bytes, so
 * the text of one key differs between the two, and some ids even read as a
 * different key in the other alphabet. Both encode the same 5-bit groups, which
 * makes the conversion a change of alphabet.
 */
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
const Z_BASE32 = 'ybndrfg8ejkmcpqxot1uwisza345h769';

function translate(id: string, from: string, to: string): string {
  // 32 bytes are 52 characters; leave anything else for the native parser.
  if (id.length !== 52 || [...id].some((char) => !from.includes(char))) return id;
  return [...id].map((char) => to[from.indexOf(char)]).join('');
}

export function nodeIdFromNative(key: { toString(): string }): string {
  return translate(key.toString(), BASE32, Z_BASE32);
}

export function nodeIdToNative(nodeId: string): string {
  return translate(nodeId, Z_BASE32, BASE32);
}
