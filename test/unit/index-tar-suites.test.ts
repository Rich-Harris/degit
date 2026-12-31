/* eslint-disable max-lines */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import * as tar from 'tar';
import degit from '../../src/index.js';
import {
	compareDirToExpected,
	createCopyFetch,
	createMockFetch,
	createMockGit,
} from '../helpers.js';
import {
	branchRefs,
	clearArchiveCache,
	createArchiveFixture,
	gitRefs,
	providerCases,
	refsHash,
} from './index-support.js';

const { suiteCache, suiteTmp } = vi.hoisted(() => ({
	suiteCache: '.tmp/index-tar-suite-cache',
	suiteTmp: '.tmp/index-tar-suite',
}));

function expectPackageArchive(dest: string) {
	compareDirToExpected(dest, {
		packages: '',
		'packages/app': '',
		'packages/app/index.js': 'export default 1\n',
		'packages/app/lib': '',
		'packages/app/lib/nested.txt': 'nested\n',
		'packages/ignored.txt': 'ignored\n',
	});
}

function truncatedGzip(archiveFile: string) {
	const archiveBuffer = fs.readFileSync(archiveFile);
	return archiveBuffer.subarray(0, Math.floor(archiveBuffer.length / 2));
}

const subdirExpected = {
	'index.js': 'export default 1\n',
	lib: '',
	'lib/nested.txt': 'nested\n',
};

function assertOneArchiveFetch(
	test: (typeof providerCases)[0],
	fetch: { calls: { url: string }[] },
) {
	assert.equal(fetch.calls.length, 1);
	assert.equal(fetch.calls[0].url, test.archiveUrl(refsHash));
}

function assertGitFallback(
	test: (typeof providerCases)[0],
	dest: string,
	gitMock: { calls: string[] },
) {
	assert.deepEqual(gitMock.calls, [`fetchRefs ${test.url}`, `clone ${test.url} ${dest} HEAD`]);
}

function assertSubdirRedownload(
	dest: string,
	test: (typeof providerCases)[0],
	fetch: { calls: { url: string }[] },
) {
	compareDirToExpected(dest, subdirExpected);
	assertOneArchiveFetch(test, fetch);
}

function assertTopLevelRedownload(
	dest: string,
	test: (typeof providerCases)[0],
	fetch: { calls: { url: string }[] },
) {
	expectPackageArchive(dest);
	assertOneArchiveFetch(test, fetch);
}

interface CacheRedownloadCase {
	name: string;
	providerFilter: (test: (typeof providerCases)[0]) => boolean;
	src?: (test: (typeof providerCases)[0]) => string;
	cacheContent: string | ((archiveFile: string) => Buffer);
	fetchSource?: 'archive' | 'corrupt' | ((archiveFile: string, suiteTmpDir: string) => string);
	gitStubs?: (test: (typeof providerCases)[0], dest: string) => Record<string, unknown>;
	cache?: boolean;
	assert: (
		test: (typeof providerCases)[0],
		dest: string,
		fetch: { calls: { url: string }[] },
		gitMock: { calls: string[] },
	) => void;
}

// eslint-disable-next-line max-lines-per-function
function runCacheRedownloadTests(cases: CacheRedownloadCase[]) {
	for (const testCase of cases) {
		for (const test of providerCases.filter(testCase.providerFilter)) {
			// eslint-disable-next-line max-lines-per-function
			it(`${testCase.name} when running on ${test.site}`, async () => {
				/* eslint-disable vitest/no-conditional-in-test */
				const dest = `${suiteTmp}/test-repo`;
				const archiveDir = path.join(suiteCache, test.site, test.user, test.name);
				clearArchiveCache(suiteCache, test);
				fs.mkdirSync(suiteTmp, { recursive: true });
				fs.mkdirSync(archiveDir, { recursive: true });
				const archiveFile = await createArchiveFixture(test.archiveRoot, suiteTmp);
				const rawContent =
					typeof testCase.cacheContent === 'function'
						? testCase.cacheContent(archiveFile)
						: testCase.cacheContent;
				fs.writeFileSync(path.join(archiveDir, `${refsHash}.tar.gz`), rawContent);
				let fetchSource: string;
				if (testCase.fetchSource === 'corrupt') {
					const corruptArchive = path.join(suiteTmp, 'corrupt-archive.tar.gz');
					fs.writeFileSync(corruptArchive, rawContent);
					fetchSource = corruptArchive;
				} else if (typeof testCase.fetchSource === 'function') {
					fetchSource = testCase.fetchSource(archiveFile, suiteTmp);
				} else {
					fetchSource = archiveFile;
				}
				if (testCase.cache) {
					fs.writeFileSync(
						path.join(archiveDir, 'map.json'),
						JSON.stringify({ HEAD: refsHash }),
					);
				}
				const gitStubs = testCase.gitStubs?.(test, dest) ?? {
					[`fetchRefs ${test.url}`]: gitRefs,
				};
				const fetch = createCopyFetch(fetchSource);
				const gitMock = createMockGit(gitStubs);
				const src = testCase.src?.(test) ?? test.publicSrc;
				const clonePromise = degit(src, {
					cache: testCase.cache,
					fetch: fetch.fn,
					git: gitMock.fn,
				}).clone(dest);
				if (testCase.cache) {
					await assert.rejects(
						async () => await clonePromise,
						(err: any) => err?.code === 'COULD_NOT_DOWNLOAD',
					);
				} else {
					await clonePromise;
				}
				testCase.assert(test, dest, fetch, gitMock);
				/* eslint-enable vitest/no-conditional-in-test */
			});
		}
	}
}

const cacheRedownloadCases: CacheRedownloadCase[] = [
	{
		name: 'falls back to git clone when a repeated extraction failure occurs',
		providerFilter: (test) => test.site === 'github',
		cacheContent: 'not a tarball',
		fetchSource: 'corrupt',
		gitStubs: (test, dest) => ({
			[`fetchRefs ${test.url}`]: gitRefs,
			[`clone ${test.url} ${dest} HEAD`]: '',
		}),
		assert: (test, dest, fetch, gitMock) => {
			assertOneArchiveFetch(test, fetch);
			assertGitFallback(test, dest, gitMock);
		},
	},
	{
		name: 'falls back to git clone when a truncated archive cannot be redownloaded',
		providerFilter: (test) => test.site === 'github',
		cacheContent: truncatedGzip,
		fetchSource: 'corrupt',
		gitStubs: (test, dest) => ({
			[`fetchRefs ${test.url}`]: gitRefs,
			[`clone ${test.url} ${dest} HEAD`]: '',
		}),
		assert: (test, dest, fetch, gitMock) => {
			assertOneArchiveFetch(test, fetch);
			assertGitFallback(test, dest, gitMock);
		},
	},
	{
		name: 'does not fall back to git clone when cache is true and the cached archive is corrupt',
		providerFilter: (test) => test.site === 'github',
		cache: true,
		cacheContent: 'not a tarball',
		gitStubs: () => ({}),
		assert: (_test, _dest, fetch, gitMock) => {
			assert.equal(fetch.calls.length, 0);
			assert.deepEqual(gitMock.calls, []);
		},
	},
	{
		name: 'redownloads the tarball for a subdirectory when the cached archive is a truncated gzip',
		providerFilter: (test) => test.site !== 'gist',
		src: (test) => `${test.publicSrc}/packages/app`,
		cacheContent: truncatedGzip,
		assert: (test, dest, fetch) => assertSubdirRedownload(dest, test, fetch),
	},
	{
		name: 'redownloads the tarball for a subdirectory when the cached archive is not a tarball',
		providerFilter: (test) => test.site === 'github',
		src: (test) => `${test.publicSrc}/packages/app`,
		cacheContent: 'not a tarball',
		assert: (test, dest, fetch) => assertSubdirRedownload(dest, test, fetch),
	},
	{
		name: 'redownloads the tarball when the cached archive is corrupted',
		providerFilter: () => true,
		cacheContent: 'not a tarball',
		assert: (test, dest, fetch) => assertTopLevelRedownload(dest, test, fetch),
	},
	{
		name: 'redownloads the tarball when the cached archive is a truncated gzip',
		providerFilter: () => true,
		cacheContent: truncatedGzip,
		assert: (test, dest, fetch) => assertTopLevelRedownload(dest, test, fetch),
	},
];

vi.mock('../../src/shared/utils.js', async () => {
	const actual = await vi.importActual<typeof import('../../src/shared/utils.js')>(
		'../../src/shared/utils.js',
	);

	return {
		...actual,
		base: path.join(process.cwd(), suiteCache),
	};
});

/* eslint-disable max-lines-per-function */
describe('degit index tar suites', () => {
	beforeEach(() => fs.rmSync(suiteTmp, { force: true, recursive: true }));
	afterEach(() => fs.rmSync(suiteTmp, { force: true, recursive: true }));

	it('preserves relative symlink targets when cloning an archive', async () => {
		const test = providerCases[0];
		const archiveRoot = path.join(suiteTmp, test.archiveRoot);
		const archiveFile = path.join(suiteTmp, 'symlinks.tar.gz');
		const dest = path.join(suiteTmp, 'test-repo');
		clearArchiveCache(suiteCache, test);
		fs.mkdirSync(path.join(archiveRoot, 'nested'), { recursive: true });
		fs.writeFileSync(path.join(archiveRoot, 'AGENTS.md'), 'instructions\n');
		fs.symlinkSync('AGENTS.md', path.join(archiveRoot, 'CLAUDE.md'));
		fs.symlinkSync('../AGENTS.md', path.join(archiveRoot, 'nested', 'link.md'));
		fs.symlinkSync('missing.md', path.join(archiveRoot, 'dangling.md'));
		await tar.create({ C: suiteTmp, file: archiveFile, gzip: true }, [test.archiveRoot]);

		await degit(test.publicSrc, {
			fetch: createCopyFetch(archiveFile).fn,
			git: createMockGit({ [`fetchRefs ${test.url}`]: gitRefs }).fn,
		}).clone(dest);

		assert.equal(fs.readlinkSync(path.join(dest, 'CLAUDE.md')), 'AGENTS.md');
		assert.equal(
			fs.readlinkSync(path.join(dest, 'nested', 'link.md')),
			path.normalize('../AGENTS.md'),
		);
		assert.equal(fs.readlinkSync(path.join(dest, 'dangling.md')), 'missing.md');
		assert.equal(fs.readFileSync(path.join(dest, 'CLAUDE.md'), 'utf8'), 'instructions\n');
	});

	providerCases.forEach((test) => {
		it(`falls back to git clone using the source transport when redirect leads to 403 for ${test.site}`, async () => {
			clearArchiveCache(suiteCache, test);
			const fetch = createMockFetch([
				{ location: test.redirectUrl, status: 302 },
				{ code: 403, message: 'Forbidden', status: 403 },
			]);
			const gitMock = createMockGit({
				[`fetchRefs ${test.url}`]: gitRefs,
				[`clone ${test.url} ${suiteTmp}/test-repo HEAD`]: '',
			});

			await degit(test.publicSrc, {
				git: gitMock.fn,
				fetch: fetch.fn,
			}).clone(`${suiteTmp}/test-repo`);

			assert.equal(fetch.calls.length, 2);
			assert.equal(fetch.calls[0].url, test.archiveUrl(refsHash));
			assert.equal(fetch.calls[1].url, test.redirectUrl);
			assert.deepEqual(gitMock.calls, [
				`fetchRefs ${test.url}`,
				`clone ${test.url} ${suiteTmp}/test-repo HEAD`,
			]);
		});
	});

	runCacheRedownloadTests(cacheRedownloadCases);

	providerCases.forEach((test) => {
		it(`uses the default branch hash when HEAD is missing for ${test.site}`, async () => {
			clearArchiveCache(suiteCache, test);
			const fetch = createCopyFetch(await createArchiveFixture(test.archiveRoot, suiteTmp));
			const gitMock = createMockGit({
				[`fetchRefs ${test.url}`]: branchRefs,
			});

			await degit(test.publicSrc, {
				git: gitMock.fn,
				fetch: fetch.fn,
			}).clone(`${suiteTmp}/test-repo`);

			expectPackageArchive(`${suiteTmp}/test-repo`);
			assert.equal(fetch.calls.length, 1);
			assert.equal(fetch.calls[0].url, test.archiveUrl(refsHash));
			assert.deepEqual(gitMock.calls, [`fetchRefs ${test.url}`]);
		});
	});

	it('throws MISSING_REF when no refs are returned for HEAD', async () => {
		const test = providerCases[1];
		const dest = '.tmp/index-suite/empty-refs';
		const gitMock = createMockGit({
			[`fetchRefs ${test.url}`]: [],
		});

		await assert.rejects(
			async () => await degit(test.publicSrc, { git: gitMock.fn }).clone(dest),
			(err: any) => err?.code === 'MISSING_REF',
		);
	});

	providerCases
		.filter((test) => test.site !== 'gist')
		.forEach((test) => {
			it(`extracts a nested subdirectory when cloning a nested path for ${test.site}`, async () => {
				const dest = `${suiteTmp}/test-repo`;
				clearArchiveCache(suiteCache, test);
				const archiveFile = await createArchiveFixture(test.archiveRoot, suiteTmp);
				const fetch = createCopyFetch(archiveFile);
				const gitMock = createMockGit({
					[`fetchRefs ${test.url}`]: gitRefs,
				});

				await degit(`${test.publicSrc}/packages/app`, {
					git: gitMock.fn,
					fetch: fetch.fn,
				}).clone(dest);

				compareDirToExpected(dest, {
					'index.js': 'export default 1\n',
					lib: '',
					'lib/nested.txt': 'nested\n',
				});
				assert.equal(fetch.calls[0].url, test.archiveUrl(refsHash));
			});
		});

	providerCases
		.filter((test) => test.site !== 'gist')
		.forEach((test) => {
			it(`throws MISSING_SUBDIR when the requested subdirectory does not exist for ${test.site}`, async () => {
				const dest = `${suiteTmp}/missing-subdir`;
				clearArchiveCache(suiteCache, test);
				const archiveFile = await createArchiveFixture(test.archiveRoot, suiteTmp);
				const fetch = createCopyFetch(archiveFile);
				const gitMock = createMockGit({
					[`fetchRefs ${test.url}`]: gitRefs,
				});

				await assert.rejects(
					async () =>
						await degit(`${test.publicSrc}/does-not-exist`, {
							git: gitMock.fn,
							fetch: fetch.fn,
						}).clone(dest),
					(err: any) => err?.code === 'MISSING_SUBDIR',
				);
			});
		});
});
/* eslint-enable max-lines-per-function */
