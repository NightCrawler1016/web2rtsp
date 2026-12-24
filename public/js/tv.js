/**
 * The channel number, when an address is a TV channel of an HDHomeRun tuner, such as
 * http://192.168.1.50:5004/auto/v5.1. The server uses this too.
 */
export const channelOf = address => /^\s*https?:\/\/[^/?#]+:5004\/(?:auto|tuner\d+)\/(?:v|ch)([\d.-]+)(?:[?#]|\s*$)/i.exec(address)?.[1] ?? null;
