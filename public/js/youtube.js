/** Whether an address belongs to YouTube. The server uses this too. */
export const isYouTube = address => /^\s*(https?:\/\/)?([\w-]+\.)?(youtube\.com|youtu\.be)\//i.test(address);

/** What a video does at its end when the user has not chosen. YouTube would go on to the video of someone else, except in a playlist. */
export const defaultEnding = addresses => (addresses.some(address => isYouTube(address) && !/[?&]list=/.test(address)) ? 'loop' : 'site');
