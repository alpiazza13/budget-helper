/** Where an email's raw content is stored (ARCHITECTURE §4 "Blob keys"). Gmail message IDs are alphanumeric. */
export const emailBlobKeys = (messageId: string) => ({
  html: `emails/${messageId}/body.html`,
  text: `emails/${messageId}/body.txt`,
  headers: `emails/${messageId}/headers.json`,
});
