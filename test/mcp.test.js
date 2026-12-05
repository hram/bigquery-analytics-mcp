import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { readConfig, runQuery, validateSql } from '../src/bigquery.js';

const config = readConfig({ BIGQUERY_BILLING_PROJECT: 'billing-project' });

test('stdio exposes the onboarding guide without contacting Google', async (t) => {
  const client = new Client({ name: 'integration-test', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/mcp.js', import.meta.url))],
    env: { BIGQUERY_SOURCES: '{"beta":"example-project.analytics_123"}' },
  }));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name), ['bigquery_setup', 'bigquery_query']);
  const guide = await client.callTool({ name: 'bigquery_setup', arguments: {} });
  assert.equal(guide.structuredContent.sources.beta, 'example-project.analytics_123');
  assert.match(guide.structuredContent.sample_sql, /events_YYYYMMDD/);
  const failure = await client.callTool({ name: 'bigquery_query', arguments: { sql: 'SELECT 1' } });
  assert.equal(failure.isError, true);
  assert.match(failure.content[0].text, /BIGQUERY_BILLING_PROJECT/);
});

test('passes SQL through a file and parses a successful BigQuery response', async () => {
  const sql = "SELECT '-- # ; DROP' AS example";
  const calls = [];
  let localFile;
  const fakeGcloud = async (command, args) => {
    assert.equal(command, 'gcloud');
    calls.push(args);
    if (args[1] === 'scp') {
      localFile = args[3].slice('localhost:'.length);
      assert.equal(await readFile(localFile, 'utf8'), sql);
      return { stdout: '', stderr: '' };
    }
    assert.equal(args[1], 'ssh');
    assert.match(args.at(-1), /bq --project_id=billing-project --location=US --format=json query/);
    assert.match(args.at(-1), /--maximum_bytes_billed=100 --max_rows=1/);
    assert.ok(!args.at(-1).includes(sql));
    return { stdout: '[{"example":"-- # ; DROP"}]\n__BQ_MCP_EXIT__=0\n', stderr: '' };
  };
  const result = await runQuery({ sql, max_rows: 1, max_bytes_billed: 100 }, config, fakeGcloud);
  assert.deepEqual(result.rows, [{ example: '-- # ; DROP' }]);
  assert.equal(result.possibly_truncated, true);
  assert.equal(calls.length, 2);
  await assert.rejects(readFile(localFile), { code: 'ENOENT' });
});

test('an SSH success cannot hide BigQuery failure or a missing exit marker', async () => {
  for (const stdout of ['\n__BQ_MCP_EXIT__=1\n', '[]']) {
    const fakeGcloud = async (_, args) => args[1] === 'scp'
      ? { stdout: '', stderr: '' }
      : { stdout, stderr: 'BigQuery error: Access Denied' };
    await assert.rejects(runQuery({ sql: 'SELECT 1', max_rows: 5 }, config, fakeGcloud), /Access Denied/);
  }
});

test('rejects writes, scripts and over-budget queries before launching Cloud Shell', async () => {
  const noCloud = () => assert.fail('Unexpected Cloud Shell invocation');
  for (const sql of ['DELETE FROM t WHERE TRUE', "SELECT '--'; DROP TABLE t", 'SELECT 1; SELECT 2', "SELECT '''a;\n''' ; DROP TABLE t"]) {
    await assert.rejects(runQuery({ sql, max_rows: 1 }, config, noCloud), /one read-only/);
  }
  await assert.rejects(runQuery({ sql: 'SELECT 1', max_rows: 1, max_bytes_billed: config.maxBytes + 1 }, config, noCloud), /configured query cap/);
  assert.equal(validateSql("/* guide */ WITH t AS (SELECT '''a;\nb''' AS x) SELECT x FROM t;"), "/* guide */ WITH t AS (SELECT '''a;\nb''' AS x) SELECT x FROM t;");
});
