// Run only with fin00_lab.py on a fresh synthetic volume.
const {chromium} = require(process.env.FIN_PLAYWRIGHT || 'playwright');
const assert = require('node:assert/strict');
const origin = 'http://127.0.0.1:18761';
const setup = process.env.FIN_SETUP;
assert.match(setup, /^[a-f0-9]{48}$/);
const email = 'owner@example.test';
const password = require('node:crypto').createHash('sha256').update(setup).digest('hex') + 'Z5!';
const project = 'FIN Smoke';
const task = 'FIN Task';
async function smoke() {
  const browser = await chromium.launch({headless:true, executablePath:process.env.APPTREK_BROWSER_EXE});
  try {
    console.log('Chromium', browser.version());
    const page = await browser.newPage({locale:'ru-RU',serviceWorkers:'block',
      viewport:{width:1920,height:1440}});
    page.setDefaultTimeout(12000);
    await page.route('**/*', route => new URL(route.request().url()).origin === origin
        ? route.continue() : route.abort());
    const errors = [];
    const revision = (await (await page.request.get(origin+'/version.json')).json()).revision;
    assert.match(revision, /^[0-9a-f]{40}$/);
    page.on('pageerror', e => errors.push(e.name));
    const button = name => page.getByRole('button',{name,exact:true});
    async function post(path, trigger) {
      const [response] = await Promise.all([
        page.waitForResponse(r => r.url().endsWith(path) && r.request().method()==='POST',{timeout:16000}),
        trigger.click()
      ]);
      console.log(path, response.status());
      assert(response.ok());
    }
    await page.goto(origin+'/setup');
    const inputs = page.locator('form input');
    for (const [i,value] of [email,password,'finowner','FIN Owner',setup].entries()) {
      await inputs.nth(i).fill(value);
    }
    await post('/auth/bootstrap',page.locator('button[type=submit]'));
    await page.waitForURL(origin+'/login');
    await page.locator('input[type=email]').fill(email);
    await page.locator('input[type=password]').fill(password);
    await post('/auth/login',page.locator('button[type=submit]'));
    await page.waitForURL(u => u.pathname !== '/login');
    for (const route of ['/team','/settings','/projects']) {
      await page.goto(origin+route+(route==='/settings'?'?section=general':''));
      await page.getByTestId('profile-button').waitFor();
      assert.equal(new URL(page.url()).pathname,route);
      assert.equal(await page.locator('meta[name=apptrek-revision]').getAttribute('content'), revision);
      if (route === '/settings') {
        await page.locator('#settings-general-version').waitFor();
        assert.equal(await page.locator('#settings-general-version').inputValue(),revision);
      }
    }
    await button('Новый проект').click();
    await page.locator('#project-create-name').fill(project);
    await post('/api/v1/projects',button('Создать проект'));
    await page.waitForURL(/\/projects\/[^/]+\/overview/);
    await page.getByText(project,{exact:true}).first().waitFor();
    const board = page.url().replace(/overview.*/, 'board');
    await page.goto(board);
    await button('Создать задачу').click();
    await page.locator('#task-create-title').fill(task);
    await post('/tasks',page.locator('form:has(#task-create-title) button[type=submit]'));
    await page.getByText(task,{exact:true}).first().waitFor();
    const [loaded] = await Promise.all([
      page.waitForResponse(r => r.url().includes('/tasks') && r.request().method()==='GET' && r.ok()),
      page.reload()
    ]);
    assert((await loaded.text()).includes(task));
    await page.getByText(task,{exact:true}).first().waitFor();
    await page.getByTestId('profile-button').click();
    await post('/auth/logout',page.getByTestId('profile-logout'));
    await page.waitForURL(origin+'/login');
    assert.deepEqual(errors,[]);
    console.log('FIN smoke PASS');
  } finally { await browser.close(); }
}
smoke().catch(e=>{console.error(e.name, e.stack.split('\n').filter(l=>l.includes('fin00_smoke.cjs')).join('\n'));process.exitCode=1;});
