import { App, type Octokit } from 'octokit';
import type { Logger } from '../logger.js';
import { errorStatus } from '../utils/async.js';

export type GitHubApp = App;
/** Installation-scoped client (REST methods, pagination, retries) returned by `app.getInstallationOctokit`. */
export type InstallationOctokit = Octokit;

export interface RepoTarget {
  installationId: number;
  repoId: number;
  owner: string;
  repo: string;
  fullName: string;
}

export interface BotIdentity {
  slug: string;
  /** Login used on comments authored by the app, e.g. `my-reviewer[bot]`. */
  login: string;
  /** Handle users @mention, e.g. `my-reviewer`. */
  handle: string;
}

export function createGitHubApp(opts: { appId: string; privateKey: string; webhookSecret: string; logger: Logger }): App {
  const log = opts.logger.child({ mod: 'octokit' });
  return new App({
    appId: opts.appId,
    privateKey: opts.privateKey,
    webhooks: { secret: opts.webhookSecret },
    log: {
      debug: (msg: string, info?: object) => log.debug(info ?? {}, msg),
      info: (msg: string, info?: object) => log.info(info ?? {}, msg),
      warn: (msg: string, info?: object) => log.warn(info ?? {}, msg),
      error: (msg: string, info?: object) => log.error(info ?? {}, msg),
    },
  });
}

export async function resolveBotIdentity(app: App, handleOverride?: string): Promise<BotIdentity> {
  const { data } = await app.octokit.request('GET /app');
  const slug = data?.slug;
  if (!slug) throw new Error('Could not resolve GitHub App slug from GET /app — check GITHUB_APP_ID / GITHUB_PRIVATE_KEY');
  return { slug, login: `${slug}[bot]`, handle: (handleOverride ?? slug).replace(/^@/, '') };
}

export function targetFromRepository(
  installationId: number,
  repository: { id: number | bigint; full_name: string },
): RepoTarget {
  const [owner = '', repo = ''] = repository.full_name.split('/');
  return { installationId, repoId: Number(repository.id), owner, repo, fullName: repository.full_name };
}

/** Reads a file at `ref`; returns null when it does not exist (or is a directory/submodule). */
export async function getFileContent(
  octokit: InstallationOctokit,
  owner: string,
  repo: string,
  path: string,
  ref: string,
): Promise<string | null> {
  try {
    const res = await octokit.rest.repos.getContent({ owner, repo, path, ref, mediaType: { format: 'raw' } });
    const data: unknown = res.data;
    if (typeof data === 'string') return data;
    if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
    if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
    if (data && typeof data === 'object' && 'content' in data && typeof (data as { content: unknown }).content === 'string') {
      return Buffer.from((data as { content: string }).content, 'base64').toString('utf8');
    }
    return null;
  } catch (err) {
    if (errorStatus(err) === 404) return null;
    throw err;
  }
}
