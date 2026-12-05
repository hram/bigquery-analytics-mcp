#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { readConfig, runQuery } from './bigquery.js';

const config = readConfig();
const server = new McpServer(
  { name: 'bigquery-analytics-mcp', version: '0.1.0' },
  { instructions: 'Call bigquery_setup first for onboarding, configuration, or troubleshooting. Use fully qualified dataset names in bigquery_query.' },
);

server.registerTool('bigquery_setup', {
  description: 'Get live configuration, access and login instructions, and a first query. Works without Google Cloud CLI or Google authentication.',
  inputSchema: {},
  annotations: { readOnlyHint: true },
}, async () => {
  const firstSource = config.sources.beta ?? Object.values(config.sources)[0];
  const guidance = {
    billing_project: config.billingProject ?? null,
    location: config.location,
    sources: config.sources,
    max_bytes_billed: config.maxBytes,
    steps: [
      'Install Google Cloud CLI on the machine that runs this MCP server.',
      'Run gcloud auth login in a terminal as that OS user, with your own Google account. Open Cloud Shell and complete any initial authorization prompts.',
      'Request bigquery.jobs.create on the billing project (BigQuery Job User) and read access on the intended datasets (BigQuery Data Viewer or equivalent).',
      'Set BIGQUERY_BILLING_PROJECT, BIGQUERY_LOCATION, and optional BIGQUERY_SOURCES in your MCP configuration, then open a fresh session.',
      'Call bigquery_query with SELECT 1 AS ok to test job creation, then run the sample on a completed export date to verify data access.',
    ],
    sample_sql: `SELECT event_name, COUNT(*) AS events FROM \`${firstSource ?? 'your-project.analytics_123456789'}.events_YYYYMMDD\` GROUP BY event_name ORDER BY events DESC LIMIT 20`,
    notes: [
      'Replace YYYYMMDD with a completed export date. For a day with both exports, prefer events_YYYYMMDD; use events_intraday_YYYYMMDD as preliminary data only when the daily export is unavailable.',
      'For a permission error, verify the Google account, billing project, and the dataset grant. For an organization policy error, ask the administrator to confirm the approved execution environment.',
      'Use minimal date ranges and aggregate results when working with analytics data.',
    ],
  };
  return { content: [{ type: 'text', text: JSON.stringify(guidance, null, 2) }], structuredContent: guidance };
});

server.registerTool('bigquery_query', {
  description: 'Run one read-only GoogleSQL SELECT or WITH query in Cloud Shell, using the configured billing project and bytes cap. Use bigquery_setup to discover the configured sources.',
  inputSchema: {
    sql: z.string().min(1).max(100_000),
    max_rows: z.number().int().min(1).max(1000).default(100),
    max_bytes_billed: z.number().int().positive().optional(),
  },
  annotations: { readOnlyHint: true, openWorldHint: true },
}, async (input) => {
  try {
    const result = await runQuery(input, config);
    return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: error.message }] };
  }
});

await server.connect(new StdioServerTransport());
