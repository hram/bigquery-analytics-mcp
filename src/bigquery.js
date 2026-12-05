import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';

const exec = promisify(execFile);
const token = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_-]*$/);
const source = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_-]*\.[A-Za-z0-9_]+$/);
const positiveInt = z.number().int().positive();
const defaultBytes = 10 * 1024 ** 3;
const defaultTimeout = 180_000;

export function readConfig(env = process.env) {
  const billingProject = env.BIGQUERY_BILLING_PROJECT
    ? token.parse(env.BIGQUERY_BILLING_PROJECT)
    : undefined;
  const sources = z.record(token, source).parse(JSON.parse(env.BIGQUERY_SOURCES || '{}'));
  const location = token.parse(env.BIGQUERY_LOCATION || 'US');
  const maxBytes = positiveInt.parse(Number(env.BIGQUERY_MAX_BYTES_BILLED || defaultBytes));
  const timeoutMs = positiveInt.parse(Number(env.BIGQUERY_TIMEOUT_MS || defaultTimeout));
  return { billingProject, sources, location, maxBytes, timeoutMs };
}

export function validateSql(sql) {
  const statement = sql.trim();
  // Match quoted tokens before scanning their contents for comments or delimiters.
  const ignored = /"""(?:\\[\s\S]|"(?!"")|[^"\\])*"""|'''(?:\\[\s\S]|'(?!'')|[^'\\])*'''|"(?:\\[^\r\n]|[^"\\\r\n])*"|'(?:\\[^\r\n]|[^'\\\r\n])*'|`(?:\\[^\r\n]|[^`\\\r\n])*`|\/\*[\s\S]*?\*\/|--[^\r\n]*|#[^\r\n]*/g;
  const checked = statement.replace(ignored, ' ').trim();
  const body = checked.replace(/;\s*$/, '');
  if (!/^(SELECT|WITH)\b/i.test(body) || /[;"'`\\]|\/\*/.test(body) ||
      /\b(?:INSERT|UPDATE|DELETE|MERGE|CREATE|DROP|ALTER|TRUNCATE|GRANT|REVOKE|CALL|EXPORT|LOAD|EXECUTE)\b/i.test(body)) {
    throw new Error('Provide one read-only GoogleSQL SELECT or WITH statement.');
  }
  return statement;
}

export function summarizeFailure(error) {
  const detail = [error.stderr, error.stdout].filter(Boolean).join('\n').trim().slice(-3000);
  if (error.code === 'ENOENT') return 'Google Cloud CLI (gcloud) was not found on PATH.';
  if (error.killed) return 'Cloud Shell timed out. Check Cloud Shell and BigQuery job history before retrying.';
  return detail || 'Google Cloud CLI failed. Run bigquery_setup for the connection checklist.';
}

const statusPattern = /^__BQ_MCP_EXIT__=(\d+)\r?$/gm;

export async function runQuery({ sql, max_rows: maxRows, max_bytes_billed: requestedBytes }, config, run = exec) {
  if (!config.billingProject) throw new Error('Set BIGQUERY_BILLING_PROJECT. Run bigquery_setup for instructions.');
  const statement = validateSql(sql);
  const maxBytes = requestedBytes ?? config.maxBytes;
  if (maxBytes > config.maxBytes) throw new Error(`The configured query cap is ${config.maxBytes} bytes.`);
  const directory = await mkdtemp(join(tmpdir(), 'bigquery-mcp-'));
  const localSql = join(directory, 'query.sql');
  const remoteSql = `.${basename(directory)}.sql`;
  const options = { timeout: config.timeoutMs, maxBuffer: 8 * 1024 ** 2 };
  try {
    await writeFile(localSql, statement, { mode: 0o600 });
    await run('gcloud', ['cloud-shell', 'scp', '--quiet', `localhost:${localSql}`, `cloudshell:~/${remoteSql}`], options);
    // The remote shell sees only validated configuration, integers and our filename.
    const command = [
      `trap 'rm -f -- "$HOME/${remoteSql}"' EXIT`,
      `bq --project_id=${config.billingProject} --location=${config.location} --format=json query --use_legacy_sql=false --maximum_bytes_billed=${maxBytes} --max_rows=${maxRows} < "$HOME/${remoteSql}"`,
      'bq_status=$?',
      'printf "\\n__BQ_MCP_EXIT__=%s\\n" "$bq_status"',
    ].join('; ');
    const { stdout, stderr } = await run('gcloud', [
      'cloud-shell', 'ssh', '--quiet', '--authorize-session', `--command=${command}`,
    ], options);
    const marker = [...stdout.matchAll(statusPattern)].at(-1);
    if (marker?.[1] !== '0') {
      const error = new Error('BigQuery did not report a successful exit.');
      error.stdout = stdout;
      error.stderr = stderr;
      throw error;
    }

    let rows;
    try {
      rows = JSON.parse(stdout.slice(0, marker.index).trim());
    } catch {
      throw new Error('BigQuery did not return valid JSON. Check your Cloud Shell startup output.');
    }
    if (!Array.isArray(rows)) throw new Error('BigQuery returned an unexpected result.');
    return {
      billing_project: config.billingProject,
      location: config.location,
      row_count: rows.length,
      possibly_truncated: rows.length === maxRows,
      rows,
    };
  } catch (error) {
    if (error.code || error.stdout || error.stderr) throw new Error(summarizeFailure(error));
    throw error;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
