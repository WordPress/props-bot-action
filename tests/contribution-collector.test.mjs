import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import GitHub from '../src/github.js';

/**
 * Original GitHub methods, restored after each test.
 *
 * @type {Object}
 */
const originalMethods = {
	commentProps: GitHub.prototype.commentProps,
	getContributorData: GitHub.prototype.getContributorData,
	getUser: GitHub.prototype.getUser,
	hasWriteAccess: GitHub.prototype.hasWriteAccess,
};

/**
 * Original `fetch()`, restored after each test.
 *
 * @type {typeof fetch}
 */
const originalFetch = globalThis.fetch;

/**
 * Builds a comment, review, or issue author.
 *
 * @param {string} login        The login.
 * @param {string} [__typename] The GraphQL actor type.
 *
 * @return {Object} The author.
 */
function actor( login, __typename = 'User' ) {
	return { __typename, login };
}

/**
 * Builds a pull request commit with its git author and co-authors.
 *
 * @param {...Object} authors The commit's authors, git author first.
 *
 * @return {Object} The commit.
 */
function commit( ...authors ) {
	return { commit: { authors: { nodes: authors } } };
}

/**
 * Number of times the collector was imported, used to bust the module cache.
 *
 * @type {number}
 */
let importCount = 0;

/**
 * Imports a fresh copy of the collector, since it keeps the contributors it
 * gathered in module state.
 *
 * @return {Promise<Object>} The module.
 */
function importCollector() {
	return import( `../src/contribution-collector.js?test=${ ++importCount }` );
}

/**
 * Runs a callback and captures the messages of one kind it logs.
 *
 * @param {string}              command  The kind of message, such as `debug` or `warning`.
 * @param {() => Promise<void>} callback The callback to run.
 *
 * @return {Promise<string[]>} The messages, in order.
 */
async function captureMessages( command, callback ) {
	const messages = [];
	const originalWrite = process.stdout.write;
	const pattern = new RegExp( `^::${ command }::(.*)` );

	process.stdout.write = ( chunk, ...args ) => {
		const match = String( chunk ).match( pattern );
		if ( match ) {
			messages.push( match[ 1 ] );
			return true;
		}
		return originalWrite.call( process.stdout, chunk, ...args );
	};

	try {
		await callback();
	} finally {
		process.stdout.write = originalWrite;
	}

	return messages;
}

describe( 'getContributorsList', () => {
	let lookedUpUsers;

	beforeEach( () => {
		process.env.GITHUB_REPOSITORY = 'WordPress/props-bot-action';
		process.env.INPUT_TOKEN = 'token';

		lookedUpUsers = [];
		globalThis.fetch = async ( url, { body } ) => {
			lookedUpUsers.push( ...JSON.parse( body ).github_user );
			return { ok: true, json: async () => ( {} ) };
		};
	} );

	afterEach( () => {
		Object.assign( GitHub.prototype, originalMethods );
		globalThis.fetch = originalFetch;

		delete process.env.GITHUB_REPOSITORY;
		delete process.env.INPUT_TOKEN;
	} );

	it( 'fails instead of listing everyone as unlinked when the WordPress.org lookup fails', async () => {
		// The lookup rejects requests with more than 100 entries this way.
		globalThis.fetch = async () => ( { ok: false, status: 400 } );
		GitHub.prototype.getContributorData = async () => ( {
			commits: { nodes: [] },
			reviews: { nodes: [ { author: actor( 'reviewer' ) } ] },
			comments: { nodes: [] },
			closingIssuesReferences: { nodes: [] },
		} );

		const { getContributorsList } = await importCollector();

		await assert.rejects(
			getContributorsList(),
			/Could not look up the WordPress\.org accounts: HTTP 400/
		);
	} );

	it( 'logs the collected contributors in debug mode', async () => {
		globalThis.fetch = async () => ( {
			ok: true,
			json: async () => ( { reviewer: { slug: 'reviewer-slug' } } ),
		} );
		GitHub.prototype.getContributorData = async () => ( {
			commits: {
				nodes: [ commit( { user: actor( 'committer' ) } ) ],
			},
			reviews: {
				nodes: [
					{ author: { __typename: 'User', login: 'reviewer' } },
				],
			},
			comments: {
				nodes: [
					{
						author: { __typename: 'User', login: 'maintainer' },
						body: '@propsbot remove someone',
					},
				],
			},
			closingIssuesReferences: { nodes: [] },
		} );
		GitHub.prototype.hasWriteAccess = async () => true;

		const { getContributorsList } = await importCollector();
		const messages = await captureMessages( 'debug', getContributorsList );
		/**
		 * Gets the debug message logged right after a label.
		 *
		 * @param {string} label The label.
		 *
		 * @return {string} The message.
		 */
		const after = ( label ) => messages[ messages.indexOf( label ) + 1 ];

		assert.equal( after( 'Committers:' ), '["committer"]' );
		assert.equal( after( 'Reviewers:' ), '["reviewer"]' );
		assert.equal(
			after( 'Props Bot command overrides:' ),
			'{"added":[],"removed":["someone","someone@git.wordpress.org"]}'
		);
		assert.deepEqual( JSON.parse( messages.at( -1 ) ), {
			github: [],
			svn: [ 'reviewer-slug' ],
			coAuthored: [
				'Co-authored-by: reviewer <reviewer-slug@git.wordpress.org>',
			],
			unlinked: [ 'committer' ],
			contributors: [
				{ github: 'committer', email: null, wporg: null },
				{ github: 'reviewer', email: null, wporg: 'reviewer-slug' },
			],
			hasGhostActivity: false,
		} );
	} );

	it( 'leaves out authors that are not user accounts', async () => {
		GitHub.prototype.getContributorData = async () => ( {
			commits: {
				nodes: [ commit( { user: actor( 'committer' ) } ) ],
			},
			reviews: {
				nodes: [
					{ author: actor( 'reviewer' ) },
					{ author: actor( 'some-review-app', 'Bot' ) },
				],
			},
			comments: {
				nodes: [
					{ author: actor( 'commenter' ), body: 'Looks good.' },
					{ author: actor( 'some-ci-app', 'Bot' ), body: 'Passed.' },
				],
			},
			closingIssuesReferences: {
				nodes: [
					{
						author: actor( 'imported-user', 'Mannequin' ),
						comments: {
							nodes: [
								{ author: actor( 'issue-commenter' ) },
								{
									author: actor(
										'WordPress',
										'Organization'
									),
								},
							],
						},
					},
				],
			},
		} );

		const { getContributorsList } = await importCollector();
		const contributorsList = await getContributorsList();

		assert.deepEqual( lookedUpUsers, [
			'committer',
			'reviewer',
			'commenter',
			'issue-commenter',
		] );
		assert.deepEqual( contributorsList.unlinked, [
			'committer',
			'reviewer',
			'commenter',
			'issue-commenter',
		] );
	} );

	it( 'credits co-authors from Co-authored-by trailers once, leaving out bots and coding agents', async () => {
		GitHub.prototype.getContributorData = async () => ( {
			commits: {
				nodes: [
					commit(
						{ user: actor( 'committer' ) },
						{ user: actor( 'co-author' ) },
						{ user: actor( 'claude' ) }
					),
					commit(
						{ user: actor( 'co-author' ) },
						{ user: actor( 'committer' ) },
						{ user: actor( 'Copilot' ) },
						{ user: actor( 'pre-commit-ci[bot]' ) },
						{
							user: null,
							name: 'Unlinked',
							email: 'unlinked@example.com',
						}
					),
				],
			},
			reviews: { nodes: [ { author: actor( 'co-author' ) } ] },
			comments: { nodes: [] },
			closingIssuesReferences: { nodes: [] },
		} );

		const { getContributorsList } = await importCollector();
		const contributorsList = await getContributorsList();

		assert.deepEqual( lookedUpUsers, [ 'committer', 'co-author' ] );
		assert.deepEqual( contributorsList.unlinked, [
			'committer',
			'co-author',
			'unlinked@example.com',
		] );
	} );

	it( 'credits unmatched authors with a WordPress.org email by that username, once, if it exists and is not removed', async () => {
		const checkedProfiles = [];
		globalThis.fetch = async ( url, { method } ) => {
			if ( 'HEAD' === method ) {
				checkedProfiles.push( url );
				return { ok: ! url.includes( '/missing/' ) };
			}
			return {
				ok: true,
				json: async () => ( { reviewer: { slug: 'reviewer-slug' } } ),
			};
		};
		GitHub.prototype.getContributorData = async () => ( {
			commits: {
				nodes: [
					commit(
						{
							user: null,
							name: 'Co-Author',
							email: 'co-author@git.wordpress.org',
						},
						{
							user: null,
							name: 'Co-Author Again',
							email: 'Co-Author@git.wordpress.org',
						},
						{
							user: null,
							name: 'Reviewer',
							email: 'reviewer-slug@git.wordpress.org',
						},
						{
							user: null,
							name: 'Removed',
							email: 'removed@git.wordpress.org',
						},
						{
							user: null,
							name: 'Missing',
							email: 'missing@git.wordpress.org',
						}
					),
				],
			},
			reviews: { nodes: [ { author: actor( 'reviewer' ) } ] },
			comments: {
				nodes: [
					{
						author: actor( 'maintainer' ),
						body: '@propsbot remove removed',
					},
				],
			},
			closingIssuesReferences: { nodes: [] },
		} );
		GitHub.prototype.hasWriteAccess = async () => true;

		const { getContributorsList } = await importCollector();
		const contributorsList = await getContributorsList();

		assert.deepEqual( contributorsList.svn, [
			'reviewer-slug',
			'co-author',
		] );
		assert.deepEqual( contributorsList.coAuthored, [
			'Co-authored-by: co-author <co-author@git.wordpress.org>',
			'Co-authored-by: reviewer <reviewer-slug@git.wordpress.org>',
		] );
		assert.deepEqual( contributorsList.unlinked, [
			'missing@git.wordpress.org',
		] );
		assert.deepEqual( checkedProfiles, [
			'https://profiles.wordpress.org/co-author/',
			'https://profiles.wordpress.org/missing/',
		] );
	} );

	it( 'credits added usernames as GitHub users first, then as WordPress.org users, once, unless they are removed', async () => {
		const checkedProfiles = [];
		globalThis.fetch = async ( url, { method } ) => {
			if ( 'HEAD' === method ) {
				checkedProfiles.push( url );
				return { ok: true, status: 200 };
			}
			return {
				ok: true,
				json: async () => ( { reviewer: { slug: 'reviewer-slug' } } ),
			};
		};
		GitHub.prototype.getContributorData = async () => ( {
			commits: { nodes: [] },
			reviews: { nodes: [ { author: actor( 'reviewer' ) } ] },
			comments: {
				nodes: [
					{ author: actor( 'paul' ), body: 'Not the same Paul.' },
					{
						author: actor( 'maintainer' ),
						body:
							'@propsbot add gh-user\n' +
							'@propsbot add Added\n' +
							'@propsbot add reviewer-slug\n' +
							'@propsbot add removed\n' +
							'@propsbot remove paul',
					},
					{
						author: actor( 'maintainer' ),
						body:
							'@propsbot add paul@git.wordpress.org\n' +
							'@propsbot remove removed@git.wordpress.org',
					},
				],
			},
			closingIssuesReferences: { nodes: [] },
		} );
		GitHub.prototype.hasWriteAccess = async () => true;

		const githubLookups = [];
		GitHub.prototype.getUser = async ( username ) => {
			githubLookups.push( username );
			return 'gh-user' === username
				? { login: 'GH-User', type: 'User' }
				: null;
		};

		const { getContributorsList } = await importCollector();
		const contributorsList = await getContributorsList();

		assert.deepEqual( githubLookups, [
			'gh-user',
			'Added',
			'reviewer-slug',
			'removed',
		] );
		assert.deepEqual( contributorsList.svn, [
			'reviewer-slug',
			'added',
			'paul',
		] );
		assert.deepEqual( contributorsList.coAuthored, [
			'Co-authored-by: reviewer <reviewer-slug@git.wordpress.org>',
			'Co-authored-by: added <added@git.wordpress.org>',
			'Co-authored-by: paul <paul@git.wordpress.org>',
		] );
		assert.deepEqual( contributorsList.unlinked, [ 'GH-User' ] );
		// WordPress.org users added by username carry their generated `@git.wordpress.org` address.
		assert.deepEqual( contributorsList.contributors, [
			{ github: 'reviewer', email: null, wporg: 'reviewer-slug' },
			{ github: 'GH-User', email: null, wporg: null },
			{ github: null, email: 'added@git.wordpress.org', wporg: 'added' },
			{ github: null, email: 'paul@git.wordpress.org', wporg: 'paul' },
		] );
		assert.deepEqual( checkedProfiles, [
			'https://profiles.wordpress.org/added/',
			'https://profiles.wordpress.org/paul/',
		] );
	} );

	it( 'leaves out added usernames that are not users, but not those it could not check', async () => {
		const checkedProfiles = [];
		globalThis.fetch = async ( url, { method } ) => {
			if ( 'HEAD' === method ) {
				checkedProfiles.push( url );
				return {
					ok: false,
					status: url.includes( '/flaky/' ) ? 503 : 404,
				};
			}
			return { ok: true, json: async () => ( {} ) };
		};
		GitHub.prototype.getContributorData = async () => ( {
			commits: { nodes: [] },
			reviews: { nodes: [] },
			comments: {
				nodes: [
					{
						author: actor( 'maintainer' ),
						body:
							'@propsbot add an-org\n' +
							'@propsbot add missing\n' +
							'@propsbot add flaky',
					},
				],
			},
			closingIssuesReferences: { nodes: [] },
		} );
		GitHub.prototype.hasWriteAccess = async () => true;
		GitHub.prototype.getUser = async ( username ) =>
			'an-org' === username
				? { login: 'an-org', type: 'Organization' }
				: null;

		const { getContributorsList } = await importCollector();
		let contributorsList;
		const warnings = await captureMessages( 'warning', async () => {
			contributorsList = await getContributorsList();
		} );

		assert.deepEqual( warnings, [
			'Ignoring the request to add @an-org, who is not a GitHub user.',
			'Ignoring the request to add missing, whose account could not be found.',
			'Could not check the WordPress.org account flaky: HTTP 503',
		] );
		assert.deepEqual( contributorsList.svn, [] );
		assert.deepEqual( contributorsList.unlinked, [
			'flaky@git.wordpress.org',
		] );
		assert.deepEqual( checkedProfiles, [
			'https://profiles.wordpress.org/missing/',
			'https://profiles.wordpress.org/flaky/',
		] );
	} );

	it( 'finds no contributors when the only one is an added username that does not exist', async () => {
		globalThis.fetch = async ( url, { method, body } ) => {
			if ( 'HEAD' === method ) {
				return { ok: false, status: 404 };
			}
			lookedUpUsers.push( ...JSON.parse( body ).github_user );
			return { ok: true, json: async () => ( {} ) };
		};
		GitHub.prototype.getContributorData = async () => ( {
			commits: { nodes: [] },
			reviews: { nodes: [] },
			comments: {
				nodes: [
					{
						author: actor( 'maintainer' ),
						body: '@propsbot add missing',
					},
				],
			},
			closingIssuesReferences: { nodes: [] },
		} );
		GitHub.prototype.hasWriteAccess = async () => true;
		GitHub.prototype.getUser = async () => null;

		const { getContributorsList } = await importCollector();

		assert.equal( await getContributorsList(), undefined );
		assert.deepEqual( lookedUpUsers, [] );
	} );
} );

/**
 * Reads an action output written to `GITHUB_OUTPUT`.
 *
 * @param {string} name The output name.
 *
 * @return {string|undefined} The value, or undefined when the output was not set.
 */
function getOutput( name ) {
	const match = fs
		.readFileSync( process.env.GITHUB_OUTPUT, 'utf8' )
		.match( new RegExp( `^${ name }<<(\\S+)\\n([\\s\\S]*?)\\n\\1$`, 'm' ) );

	return match ? match[ 2 ] : undefined;
}

describe( 'run', () => {
	let outputDir;

	beforeEach( () => {
		outputDir = fs.mkdtempSync( path.join( os.tmpdir(), 'props-bot-' ) );
		process.env.GITHUB_OUTPUT = path.join( outputDir, 'output' );
		fs.writeFileSync( process.env.GITHUB_OUTPUT, '' );

		process.env.GITHUB_REPOSITORY = 'WordPress/props-bot-action';
		process.env.INPUT_TOKEN = 'token';

		GitHub.prototype.commentProps = async () => {};
	} );

	afterEach( () => {
		Object.assign( GitHub.prototype, originalMethods );
		globalThis.fetch = originalFetch;
		fs.rmSync( outputDir, { recursive: true, force: true } );

		delete process.env.GITHUB_OUTPUT;
		delete process.env.GITHUB_REPOSITORY;
		delete process.env.INPUT_TOKEN;
	} );

	it( 'outputs the contributors with their GitHub and WordPress.org accounts', async () => {
		globalThis.fetch = async () => ( {
			ok: true,
			json: async () => ( { committer: { slug: 'committer-slug' } } ),
		} );
		GitHub.prototype.getContributorData = async () => ( {
			commits: {
				nodes: [
					commit(
						{ user: actor( 'committer' ) },
						{
							user: null,
							name: 'Co-Author',
							email: 'co-author@git.wordpress.org',
						},
						{
							user: null,
							name: 'Unlinked',
							email: 'unlinked@example.com',
						}
					),
				],
			},
			reviews: { nodes: [ { author: actor( 'reviewer' ) } ] },
			comments: { nodes: [] },
			closingIssuesReferences: { nodes: [] },
		} );

		const { run } = await importCollector();
		await run();

		assert.deepEqual( JSON.parse( getOutput( 'contributors' ) ), [
			{ github: 'committer', email: null, wporg: 'committer-slug' },
			{
				github: null,
				email: 'co-author@git.wordpress.org',
				wporg: 'co-author',
			},
			{ github: null, email: 'unlinked@example.com', wporg: null },
			{ github: 'reviewer', email: null, wporg: null },
		] );
	} );

	it( 'outputs an empty list when there are no contributors', async () => {
		GitHub.prototype.getContributorData = async () => ( {
			commits: { nodes: [] },
			reviews: { nodes: [] },
			comments: { nodes: [] },
			closingIssuesReferences: { nodes: [] },
		} );

		const { run } = await importCollector();
		await run();

		assert.equal( getOutput( 'contributors' ), '[]' );
	} );

	it( 'credits reporters of Trac tickets linked in the description, once, unless already credited, removed, or missing', async () => {
		const reporters = {
			'https://meta.trac.wordpress.org/query?id=1&col=reporter&format=csv':
				'Reporter',
			'https://meta.trac.wordpress.org/query?id=2&col=reporter&format=csv':
				'reporter',
			'https://core.trac.wordpress.org/query?id=3&col=reporter&format=csv':
				'reviewer-slug',
			'https://core.trac.wordpress.org/query?id=4&col=reporter&format=csv':
				'removed',
			'https://core.trac.wordpress.org/query?id=5&col=reporter&format=csv':
				'co-author',
			'https://core.trac.wordpress.org/query?id=6&col=reporter&format=csv':
				'missing',
		};
		globalThis.fetch = async ( url, { method } = {} ) => {
			if ( url in reporters ) {
				return {
					ok: true,
					text: async () =>
						`id,reporter\r\n1,${ reporters[ url ] }\r\n`,
				};
			}
			if ( 'HEAD' === method ) {
				return url.includes( '/missing/' )
					? { ok: false, status: 404 }
					: { ok: true };
			}
			return {
				json: async () => ( { reviewer: { slug: 'reviewer-slug' } } ),
			};
		};
		GitHub.prototype.getContributorData = async () => ( {
			body:
				'Fixes https://meta.trac.wordpress.org/ticket/1.\n' +
				'See https://meta.trac.wordpress.org/ticket/2, ' +
				'https://core.trac.wordpress.org/ticket/3, ' +
				'https://core.trac.wordpress.org/ticket/4, ' +
				'https://core.trac.wordpress.org/ticket/5, and ' +
				'https://core.trac.wordpress.org/ticket/6.',
			commits: {
				nodes: [
					commit( {
						user: null,
						name: 'Co-Author',
						email: 'co-author@git.wordpress.org',
					} ),
				],
			},
			reviews: { nodes: [ { author: actor( 'reviewer' ) } ] },
			comments: {
				nodes: [
					{
						author: actor( 'maintainer' ),
						body: '@propsbot remove removed',
					},
				],
			},
			closingIssuesReferences: { nodes: [] },
		} );
		GitHub.prototype.hasWriteAccess = async () => true;

		const { getContributorsList } = await importCollector();
		const contributorsList = await getContributorsList();

		assert.deepEqual( contributorsList.svn, [
			'reviewer-slug',
			'co-author',
			'reporter',
		] );
		assert.deepEqual( contributorsList.coAuthored, [
			'Co-authored-by: co-author <co-author@git.wordpress.org>',
			'Co-authored-by: reviewer <reviewer-slug@git.wordpress.org>',
			'Co-authored-by: reporter <reporter@git.wordpress.org>',
		] );
		assert.deepEqual( contributorsList.unlinked, [] );
	} );

	it( 'looks up the reporters of at most 10 linked Trac tickets', async () => {
		const tracRequests = [];
		globalThis.fetch = async ( url, { method } = {} ) => {
			if ( new URL( url ).hostname.endsWith( '.trac.wordpress.org' ) ) {
				tracRequests.push( url );
				return { ok: true, text: async () => 'id,reporter\r\n' };
			}
			if ( 'HEAD' === method ) {
				return { ok: true };
			}
			return { json: async () => ( {} ) };
		};
		GitHub.prototype.getContributorData = async () => ( {
			body: Array.from(
				{ length: 11 },
				( _, i ) => `https://core.trac.wordpress.org/ticket/${ i + 1 }`
			).join( '\n' ),
			commits: { nodes: [ commit( { user: actor( 'committer' ) } ) ] },
			reviews: { nodes: [] },
			comments: { nodes: [] },
			closingIssuesReferences: { nodes: [] },
		} );

		const { getContributorsList } = await importCollector();
		await getContributorsList();

		assert.equal( tracRequests.length, 10 );
		assert.ok( ! tracRequests.some( ( url ) => url.includes( 'id=11&' ) ) );
	} );
} );
