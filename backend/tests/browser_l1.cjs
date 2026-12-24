// Runs only against the isolated server started by test_browser_l1.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { origin, project, other, task, assignment, owner, reviewer } =
  JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);

async function run() {
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.APPTREK_BROWSER_EXE ? { executablePath: process.env.APPTREK_BROWSER_EXE } : {}),
  });
  const errors = [];
  async function login([email, password]) {
    const page = await browser.newPage({ locale: 'ru-RU' });
    page.setDefaultTimeout(10000);
    page.on('pageerror', e => errors.push(e.name));
    await page.goto(origin + '/login');
    await page.locator('input[type=email]').fill(email);
    await page.locator('input[type=password]').fill(password);
    await page.locator('button[type=submit]').click();
    await page.waitForURL(url => !url.pathname.startsWith('/login'));
    return page;
  }
  const button = (page, name) => page.getByRole('button', { name, exact: true });
  try {
    const page = await login(owner);
    await page.goto(origin + '/tasks/' + task);
    await button(page, 'Изменить требования').click();
    await page.locator('#task-spec-body').fill('Review the assigned document');
    await button(page, 'Добавить критерий').click();
    await page.getByLabel(/check-1/).fill('Confirm the document');
    const spec = page.waitForResponse(r => r.url().endsWith('/spec-revisions') &&
      r.request().method() === 'POST');
    await button(page, 'Добавить ревизию').click();
    assert.equal((await spec).status(), 201);
    await page.getByText('Confirm the document', { exact: true }).waitFor();
    await page.goto(origin + '/projects/' + project + '/settings');
    await button(page, 'Интеграции').click();
    await page.locator('summary').filter({ hasText: /Активных токенов/ }).click();
    assert.equal(await page.getByLabel('Имя токена').isVisible(), false);
    await page.locator('summary').filter({ hasText: 'Выпустить токен' }).click();
    await page.getByLabel('Имя токена').fill('test single assignment');
    await page.getByRole('combobox', { name: 'Область задач', exact: true }).selectOption(assignment);
    for (const right of ['Чтение назначений', 'Захват назначений', 'Отправка сдачи', 'Запрос ревью']) {
      await page.getByLabel(right, { exact: true }).check();
    }
    await page.getByLabel(/guide · v1/).check();
    await button(page, 'Выпустить').click();
    const token = await page.locator('.token-reveal code').innerText();
    await page.context().close();

    async function harness(path, body) {
      const response = await fetch(origin + '/api/v1/harness/' + path, {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + token, 'Idempotency-Key': randomUUID(),
                   'Content-Type': 'application/json' },
        body: body && JSON.stringify(body),
      });
      const value = await response.json();
      assert.ok(response.ok, 'harness ' + response.status + ' ' + value.reason_code);
      return value;
    }
    const root = 'assignments/' + assignment;
    const details = (await harness(root)).assignment;
    assert.equal(details.token_bound_to_assignment, true);
    assert.deepEqual(details.context_documents.map(d => d.key), ['guide']);
    const claimed = (await harness(root + '/claim', { version: details.version })).assignment;
    const submitted = await harness(root + '/submissions', {
      version: claimed.version, summary: 'Browser acceptance fixture',
      branch: 'feature/test', head_sha: 'a'.repeat(40),
      criteria: [{ key: 'check-1', status: 'passed' }],
      evidence: [{ kind: 'manual', criterion: 'check-1', uri_or_text: 'Test fixture', status: 'passed' }],
    });
    await harness('submissions/' + submitted.submission.id + '/review',
      { version: submitted.assignment.version });

    const review = await login(reviewer);
    assert.equal((await review.request.get(origin + '/api/v1/projects/' + other)).status(), 404);
    await review.goto(origin + '/tasks/' + task);
    await review.getByText('Результаты', { exact: true }).first().click();
    await review.getByText('Доказательства (1)', { exact: true }).click();
    await review.getByText('Test fixture', { exact: true }).waitFor();
    await button(review, 'Ревью').click();
    await review.locator('#task-review-comment').fill('Independent review of test fixture');
    const post = review.waitForResponse(r => r.url().endsWith('/reviews') && r.request().method() === 'POST');
    await button(review, 'Отправить ревью').click();
    assert.equal((await post).status(), 201);
    const status = await harness(root + '/status');
    assert.equal(status.reviews.length, 1);
    assert.equal(status.reviews[0].submission_id, submitted.submission.id);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}
run().catch(err => {
  console.error(err.message.replace(/ap_[\w-]+/g, '[redacted]').slice(0, 1000));
  process.exitCode = 1;
});
