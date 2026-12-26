// Presses buttons and fills fields on the app's own page, starting at the card of the stream with the given
// name, or anywhere without a name. Runs inside the app's container.
import puppeteer from 'puppeteer-core';

const [password, name, ...buttons] = process.argv.slice(2);
const browser = await puppeteer.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
try {
  const page = await browser.newPage();
  await page.goto('http://127.0.0.1:8080');
  await page.locator('#sign-in [name=password]').fill(password);
  await page.keyboard.press('Enter');
  await page.waitForSelector('.card');
  // Not with the mouse, because the cards of other streams move while the test runs.
  if (name) {
    await page.evaluate(name => {
      [...document.querySelectorAll('.card')].find(card => card.querySelector('h2').textContent === name).querySelector('[data-do=menu]').click();
    }, name);
  }
  let question = '';
  for (const text of buttons) {
    const [, label, value] = /^(.+?)=(.*)$/.exec(text) ?? [];
    if (label) {
      const field = await page.waitForFunction(label => [...document.querySelectorAll('dialog label')]
        .find(el => el.textContent.startsWith(label) && el.checkVisibility())?.control, {}, label);
      // On a box, Enter must not press the button of the dialog.
      if (await field.evaluate(el => el.type === 'checkbox')) {
        await field.press('Enter');
        await field.press('Space');
        continue;
      }
      await field.evaluate((el, value) => {
        el.value = [...el.options ?? []].find(option => option.text.startsWith(value))?.value ?? value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }, value);
      continue;
    }
    // Only buttons that a person can see, in the menu, a dialog or at the top.
    const button = await page.waitForFunction(text => [...document.querySelectorAll('.menu button, dialog button, .top button')]
      .find(el => el.textContent === text && el.checkVisibility()), {}, text);
    question ||= await button.evaluate(el => el.closest('#copy-clicks')?.querySelector('h2').textContent ?? '');
    await button.evaluate(el => el.click());
  }
  await page.waitForFunction(() => !document.querySelector('dialog[open]'));
  console.log(question);
} finally {
  await browser.close();
}
