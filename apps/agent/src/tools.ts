import { betaZodTool } from '@anthropic-ai/sdk/helpers/beta/zod';
import { z } from 'zod';
import { redact, truncate } from './redact.js';

const MAX_MINUTES = 6 * 60;
const MAX_RESULT_CHARS = 6000;
const MAX_LINE_CHARS = 500;
const MAX_SERIES = 20;
const POINTS = 20;
const TIMEOUT_MS = 15_000;

export interface ToolsOptions {
  prometheusUrl: string;
  lokiUrl: string;
  runbooks: ReadonlyMap<string, string>;
  // Called before each tool runs; throws once the investigation is out of
  // queries.
  spend: () => void;
  now?: () => Date;
}

const metric = z.record(z.string(), z.string());
const sample = z.tuple([z.number(), z.string()]);
const matrix = z.array(z.object({ metric, values: z.array(sample) }));

const prometheusResponse = z.object({
  data: z.discriminatedUnion('resultType', [
    z.object({
      resultType: z.literal('vector'),
      result: z.array(z.object({ metric, value: sample })),
    }),
    z.object({ resultType: z.literal('matrix'), result: matrix }),
    z.object({ resultType: z.literal('scalar'), result: sample }),
    z.object({ resultType: z.literal('string'), result: sample }),
  ]),
});

const lokiResponse = z.object({
  data: z.discriminatedUnion('resultType', [
    z.object({
      resultType: z.literal('streams'),
      result: z.array(
        z.object({
          stream: metric,
          values: z.array(z.tuple([z.string(), z.string()]).rest(z.unknown())),
        }),
      ),
    }),
    z.object({ resultType: z.literal('matrix'), result: matrix }),
  ]),
});

function time(seconds: number): string {
  return `${new Date(seconds * 1000).toISOString().slice(11, 19)}Z`;
}

function labels(of: Record<string, string>): string {
  const pairs = Object.entries(of).map(([name, value]) => `${name}="${value}"`);
  return `{${pairs.join(', ')}}`;
}

function short(value: string): string {
  const number = Number(value);
  return Number.isFinite(number)
    ? String(Number(number.toPrecision(4)))
    : value;
}

function formatMatrix(series: z.infer<typeof matrix>): string {
  return formatSeries(
    series.map(
      ({ metric, values }) =>
        `${labels(metric)} ${values
          .map(([at, value]) => `${time(at)}=${short(value)}`)
          .join(' ')}`,
    ),
  );
}

function formatSeries(lines: string[]): string {
  if (lines.length === 0) {
    return 'No data.';
  }
  const shown = lines.slice(0, MAX_SERIES);
  if (lines.length > MAX_SERIES) {
    shown.push(
      `[${lines.length - MAX_SERIES} more series: aggregate or filter the query]`,
    );
  }
  return shown.join('\n');
}

async function get(
  source: string,
  url: URL,
  params: Record<string, string>,
): Promise<unknown> {
  url.search = new URLSearchParams(params).toString();
  let response: Response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    // An answer too: Prometheus itself may be what is down.
    throw new Error(`${source} did not answer`);
  }
  const body = await response.text();
  if (!response.ok) {
    throw new Error(
      `${source} answered ${response.status}: ${truncate(redact(body), 500)}`,
    );
  }
  return JSON.parse(body);
}

// All the model can do: read metrics, logs and runbooks. What a tool returns
// goes to the Claude API, so it is redacted, and cut only after that: half a
// key would no longer look like one.
export function createTools({
  prometheusUrl,
  lokiUrl,
  runbooks,
  spend,
  now = () => new Date(),
}: ToolsOptions) {
  const minutes = z.number().int().min(1).max(MAX_MINUTES);
  const result = (text: string) => truncate(redact(text), MAX_RESULT_CHARS);

  return [
    betaZodTool({
      name: 'query_prometheus',
      description:
        'Runs a PromQL query. Without minutes, returns the values now. ' +
        `With minutes, returns ${POINTS} points over the last minutes, to see how a value changed.`,
      inputSchema: z.object({
        query: z.string().min(1).max(1000).describe('PromQL expression'),
        minutes: minutes.optional().describe('How far back to look'),
      }),
      run: async ({ query, minutes: range }) => {
        spend();
        const end = Math.floor(now().getTime() / 1000);
        const url = new URL(
          range === undefined ? '/api/v1/query' : '/api/v1/query_range',
          prometheusUrl,
        );
        const { data } = prometheusResponse.parse(
          await get('Prometheus', url, {
            query,
            timeout: '10s',
            ...(range === undefined
              ? { time: String(end) }
              : {
                  start: String(end - range * 60),
                  end: String(end),
                  step: String(Math.max(15, Math.ceil((range * 60) / POINTS))),
                }),
          }),
        );
        switch (data.resultType) {
          case 'matrix':
            return result(formatMatrix(data.result));
          case 'vector':
            return result(
              formatSeries(
                data.result.map(
                  ({ metric, value }) => `${labels(metric)} ${short(value[1])}`,
                ),
              ),
            );
          default:
            return result(data.result[1]);
        }
      },
    }),
    betaZodTool({
      name: 'query_loki',
      description:
        'Runs a LogQL query over the logs of the last minutes, newest first.',
      inputSchema: z.object({
        query: z
          .string()
          .min(1)
          .max(1000)
          .describe('LogQL, such as {service="deliver", level="error"}'),
        minutes: minutes.describe('How far back to look'),
        limit: z.number().int().min(1).max(50).describe('Most lines to return'),
      }),
      run: async ({ query, minutes: range, limit }) => {
        spend();
        const end = now().getTime();
        const { data } = lokiResponse.parse(
          await get('Loki', new URL('/loki/api/v1/query_range', lokiUrl), {
            query,
            limit: String(limit),
            direction: 'backward',
            start: `${end - range * 60_000}000000`,
            end: `${end}000000`,
          }),
        );
        if (data.resultType === 'matrix') {
          return result(formatMatrix(data.result));
        }
        const lines = data.result
          .flatMap(({ stream, values }) =>
            values.map(([at, line]) => ({
              at: BigInt(at),
              text: `${new Date(Number(BigInt(at) / 1_000_000n)).toISOString()} ${stream.service ?? ''} ${truncate(redact(line), MAX_LINE_CHARS)}`,
            })),
          )
          .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
        return lines.length === 0
          ? 'No log lines.'
          : result(lines.map(({ text }) => text).join('\n'));
      },
    }),
    betaZodTool({
      name: 'read_runbook',
      description: 'Returns one of the project runbooks, in Portuguese.',
      inputSchema: z.object({
        name: z.enum([...runbooks.keys()] as [string, ...string[]]),
      }),
      run: ({ name }) => {
        spend();
        return runbooks.get(name) ?? 'No such runbook.';
      },
    }),
  ];
}
