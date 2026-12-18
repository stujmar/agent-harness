export function isTextFile(file) {
  return !/\.(?:png|jpe?g|gif|webp|ico|avif|wav|mp3|ogg|woff2?|ttf)$/i.test(file);
}
