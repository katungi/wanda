/** What a command printed, without the codes that color it and name its links. */
// eslint-disable-next-line no-control-regex
export const plain = (text: string) => text.replaceAll(/\u001b\[[0-9;?]*[A-Za-z]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '');
