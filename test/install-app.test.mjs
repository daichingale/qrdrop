import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';

const source = await readFile(new URL('../docs/install-app.mjs',import.meta.url),'utf8');

function setup({standalone = false} = {}) {
  const events = {};
  const button = {
    hidden: true,
    addEventListener(type,handler) { events[type] = handler; },
  };
  runInNewContext(source,{
    document: {getElementById: () => button},
    matchMedia: () => ({matches: standalone}),
    navigator: {},
    window: {addEventListener(type,handler) { events[type] = handler; }},
  });
  return {button,events};
}

test('install is offered only when the browser allows it, and only once per event',async () => {
  const {button,events} = setup();
  let prompted = 0, prevented = false;
  assert.equal(button.hidden,true);
  events.beforeinstallprompt({
    preventDefault() { prevented = true; },
    async prompt() { prompted++; },
  });
  assert.equal(prevented,true);
  assert.equal(button.hidden,false);
  await Promise.all([events.click(),events.click()]);
  assert.equal(prompted,1);
  assert.equal(button.hidden,true);
});

test('installation via browser chrome or an installed window leaves no install button',() => {
  const offer = {preventDefault() {}};
  const installed = setup({standalone: true});
  installed.events.beforeinstallprompt(offer);
  assert.equal(installed.button.hidden,true);

  const browser = setup();
  browser.events.beforeinstallprompt(offer);
  browser.events.appinstalled();
  assert.equal(browser.button.hidden,true);
});
