import { launch } from './drive.mjs';
const { app, page, shot } = await launch();
await page.waitForTimeout(2500);
await shot('01-home');
const rows = await page.locator('[data-testid="session-row"]').count();
console.log('session rows:', rows);
console.log('titles:', (await page.locator('.side-text').allTextContents()).slice(0, 8).map((t) => t.slice(0, 50)));
if (rows) {
  await page.locator('[data-testid="session-row"]').nth(1).click();
  await page.waitForSelector('[data-testid="chat"]');
  await page.waitForTimeout(3500);
  await shot('02-chat');
  console.log('items:', await page.locator('.chat-col > *').count());
}
await app.close();
