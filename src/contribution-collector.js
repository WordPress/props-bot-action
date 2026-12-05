import * as core from '@actions/core';
import * as github from '@actions/github';
import { getPropsOverrides, parseCommands } from './commands.js';
import GitHub from './github.js';
import { getTracReporter, getTracTickets } from './trac.js';
import { getWPOrgData, wpOrgUserExists } from './utils.js';

const { context } = github;
const gh = new GitHub();
const owner = context.repo.owner;
const repo = context.repo.repo;
let prNumber = context.payload?.pull_request?.number;
if ( 'issue_comment' === context.eventName ) {
	prNumber = context.payload?.issue?.number;
}

/**
 * Types of contributions collected.
 *
 * @type {string[]}
 */
const contributorTypes = [
	'committers',
	'reviewers',
	'commenters',
	'reporters',
	'added',
	'unlinked',
];

/**
 * The most linked Trac tickets whose reporters are credited.
 *
 * @type {number}
 */
const maxTracTickets = 10;

/**
 * Lowercased usernames removed from the props through Props Bot commands.
 *
 * @type {Set<string>}
 */
const removedUsers = new Set();

/**
 * Map of user data objects, keyed by contributor identity.
 *
 * Uses a null-prototype object so untrusted keys (e.g. an author email of
 * `length` or `__proto__`) cannot collide with built-in properties.
 *
 * @type {Object}
 */
const userData = Object.create( null );

/**
 * A list of contributors grouped by the type of contribution.
 *
 * @type {Object<string, Set<string>>}
 */
const contributors = contributorTypes.reduce( ( acc, type ) => {
	acc[ type ] = new Set();
	return acc;
}, {} );

export async function run() {
	// Get a list of contributors.
	const contributorsList = await getContributorsList();

	core.setOutput(
		'contributors',
		JSON.stringify( contributorsList?.contributors ?? [] )
	);

	// Comment on the pull request.
	await gh.commentProps( {
		context,
		contributorsList,
	} );
}

/**
 * Prepares a list of contributors for a pull request.
 * - Collects user data from GitHub.
 * - Collects user data from WordPress.org.
 * - Generates a list of contributors.
 *
 * @return {Promise<Object|undefined>} The lists of contributors, or undefined if there are none.
 * @async
 */
export async function getContributorsList() {
	const contributorData = await gh.getContributorData( {
		owner,
		repo,
		prNumber,
	} );

	core.debug( 'Raw contributor data:' );
	debugValue( contributorData );

	const overrides = await getPropsOverrides(
		contributorData.comments.nodes,
		( username ) => gh.hasWriteAccess( { owner, repo, username } )
	);
	overrides.removed.forEach( ( username ) => removedUsers.add( username ) );

	core.debug( 'Props Bot command overrides:' );
	debugValue( overrides );

	// Keep track of whether the Ghostbusters are needed.
	let hasGhostActivity = false;

	// Process pull request commit authors, including co-authors from `Co-authored-by` trailers.
	const commitAuthors = ( contributorData?.commits?.nodes || [] ).flatMap(
		( { commit } ) => commit.authors.nodes
	);
	for ( const author of commitAuthors ) {
		// Set a trap for some ghosts.
		if ( ! author ) {
			hasGhostActivity = true;
			continue;
		}

		/*
		 * Commits are sometimes made by an email that is not associated with a GitHub account.
		 * For these, info that may help us guess later.
		 */
		if ( null === author.user ) {
			const email = author.email;

			if ( ! isWellFormedEmail( email ) ) {
				core.warning(
					`Ignoring an unlinked commit with an untrusted author email: ${ email }`
				);
				hasGhostActivity = true;
				continue;
			}

			contributors.committers.add( email );
			userData[ email ] = {
				name: author.name,
				email,
			};
		} else {
			if ( skipUser( author.user ) ) {
				continue;
			}

			contributors.committers.add( author.user.login );
			userData[ author.user.login ] = author.user;
		}
	}

	core.debug( 'Committers:' );
	debugValue( contributors.committers );

	// Process pull request reviews.
	contributorData.reviews.nodes
		.filter( ( review ) => {
			if ( ! review.author ) {
				hasGhostActivity = true;
				return false;
			}
			return ! skipUser( review.author );
		} )
		.forEach( ( review ) =>
			contributors.reviewers.add( review.author.login )
		);

	core.debug( 'Reviewers:' );
	debugValue( contributors.reviewers );

	// Process pull request comments.
	contributorData.comments.nodes
		.filter( ( comment ) => {
			if ( ! comment.author ) {
				hasGhostActivity = true;
				return false;
			}

			// Asking Props Bot to change the props is not a contribution in itself.
			if ( parseCommands( comment.body ).isCommandOnly ) {
				return false;
			}

			return ! skipUser( comment.author );
		} )
		.forEach( ( comment ) =>
			contributors.commenters.add( comment.author.login )
		);

	core.debug( 'Commenters:' );
	debugValue( contributors.commenters );

	// Process reporters and commenters for linked issues.
	for ( const linkedIssue of contributorData.closingIssuesReferences.nodes ) {
		// Lay a proton trap for any more ghosts.
		if ( ! linkedIssue.author ) {
			hasGhostActivity = true;
		} else if ( ! skipUser( linkedIssue.author ) ) {
			contributors.reporters.add( linkedIssue.author.login );
		}

		for ( const issueComment of linkedIssue.comments.nodes ) {
			if ( ! issueComment.author || skipUser( issueComment.author ) ) {
				continue;
			}

			contributors.commenters.add( issueComment.author.login );
		}
	}

	// The description is up to the PR author, so it can't send Trac an unbounded number of requests.
	const tracTickets = getTracTickets( contributorData.body );
	if ( tracTickets.length > maxTracTickets ) {
		core.warning(
			`Only the reporters of the first ${ maxTracTickets } of the ${ tracTickets.length } linked Trac tickets are credited.`
		);
	}
	const tracReporters = await Promise.all(
		tracTickets.slice( 0, maxTracTickets ).map( getTracReporter )
	);

	// Trac reporters go by their WordPress.org email, so they are credited like co-authors without a GitHub account.
	for ( const reporter of tracReporters ) {
		const email = `${ reporter }@git.wordpress.org`;
		if ( reporter && ! contributorAlreadyPresent( email ) ) {
			contributors.reporters.add( email );
		}
	}

	core.debug( 'Reporters:' );
	debugValue( contributors.reporters );

	core.debug( 'Commenters (including linked issues):' );
	debugValue( contributors.commenters );

	// Process contributors added through Props Bot commands.
	for ( const username of overrides.added ) {
		// A username given as its WordPress.org email is not looked up on GitHub.
		const isWPOrgEmail = username.includes( '@' );
		const user = isWPOrgEmail ? null : await gh.getUser( username );

		if ( user ) {
			if ( 'User' !== user.type ) {
				core.warning(
					`Ignoring the request to add @${ username }, who is not a GitHub user.`
				);
			} else if ( ! contributorAlreadyPresent( user.login ) ) {
				contributors.added.add( user.login );
				userData[ user.login ] = user;
			}
			continue;
		}

		// Without a GitHub account by that name, it can still be a WordPress.org user, credited like a co-author without one.
		const email = (
			isWPOrgEmail ? username : `${ username }@git.wordpress.org`
		).toLowerCase();

		if ( ! contributorAlreadyPresent( email ) ) {
			contributors.added.add( email );
			userData[ email ] = { email };
		}
	}

	core.debug( 'Added through Props Bot commands:' );
	debugValue( contributors.added );

	// Only the WordPress.org slug is added to these entries later, so there's nothing to look up.
	for ( const username of [
		...contributors.reviewers,
		...contributors.commenters,
		...contributors.reporters,
	] ) {
		userData[ username ] = { login: username };
	}

	// No contributors were gathered.
	if (
		contributorTypes.every( ( type ) => 0 === contributors[ type ].size )
	) {
		core.info( 'No contributors found.' );
		return;
	}

	// Contributors without a GitHub account are keyed by email, which the lookup can't match and which count against its limit.
	const githubUsers = contributorTypes
		.flatMap( ( type ) => [ ...contributors[ type ] ] )
		.filter( ( contributor ) => ! contributor.includes( '@' ) );

	core.debug( 'GitHub contributor usernames:' );
	debugValue( githubUsers );

	// List to return from the function.
	const contributorLists = {};
	contributorLists.github = [];

	// Collect WordPress.org usernames
	const wpOrgData =
		githubUsers.length > 0 ? await getWPOrgData( githubUsers ) : {};
	contributorLists.svn = [];

	core.debug( 'WordPress.org raw data:' );
	debugValue( wpOrgData );

	const linkedSlugs = new Set();

	// Add each contributor's wp.org username to their user data.
	Object.keys( userData ).forEach( ( contributor ) => {
		if (
			Object.prototype.hasOwnProperty.call( wpOrgData, contributor ) &&
			wpOrgData[ contributor ] !== false
		) {
			userData[ contributor ].dotOrg = wpOrgData[ contributor ].slug;
			contributorLists.svn.push( wpOrgData[ contributor ].slug );
			linkedSlugs.add( wpOrgData[ contributor ].slug );
		}
	} );

	// Runs once all GitHub accounts are linked, since those can be the same WordPress.org accounts.
	for ( const contributor of Object.keys( userData ) ) {
		const slug = getWPOrgSlugFromEmail( contributor );
		if ( ! slug ) {
			continue;
		}

		// Already credited through a GitHub account or another email, or removed through a Props Bot command.
		if (
			linkedSlugs.has( slug ) ||
			removedUsers.has( `${ slug }@git.wordpress.org` )
		) {
			contributorTypes.forEach( ( type ) =>
				contributors[ type ].delete( contributor )
			);
			continue;
		}

		// Unknown accounts stay unlinked, so a typo doesn't make it into the props.
		const exists = await wpOrgUserExists( slug );
		if ( ! exists ) {
			// Added usernames and Trac reporters that don't exist have no GitHub account to list as unlinked.
			if (
				false === exists &&
				contributors.added.delete( contributor )
			) {
				core.warning(
					`Ignoring the request to add ${ slug }, whose account could not be found.`
				);
			} else if (
				false === exists &&
				contributors.reporters.delete( contributor )
			) {
				core.warning(
					`Leaving out the Trac reporter ${ slug }, whose account could not be found.`
				);
			}
			continue;
		}

		linkedSlugs.add( slug );
		userData[ contributor ].dotOrg = slug;
		contributorLists.svn.push( slug );
	}

	// The contributors left out above can have been the only ones.
	if (
		contributorTypes.every( ( type ) => 0 === contributors[ type ].size )
	) {
		core.info( 'No contributors found.' );
		return;
	}

	contributorLists.coAuthored = [];
	contributorLists.unlinked = [];
	contributorLists.contributors = [];

	contributorTypes.forEach( ( priority ) => {
		// Skip an empty set of contributors.
		if ( contributors[ priority ].size === 0 ) {
			return;
		}

		[ ...contributors[ priority ] ]
			.map( ( username ) => {
				if ( 'unlinked' === priority ) {
					core.debug( 'Unlinked contributor: ' + username );
					return null;
				}

				const { dotOrg } = userData[ username ];
				const email = username.includes( '@' ) ? username : null;
				contributorLists.contributors.push( {
					github: email ? null : username,
					email,
					wporg: dotOrg ?? null,
				} );

				if (
					! Object.prototype.hasOwnProperty.call(
						userData[ username ],
						'dotOrg'
					)
				) {
					contributorLists.unlinked.push( username );
					return null;
				}

				// Contributors without a GitHub account are keyed by email, so they go by their WordPress.org username.
				const name = username.includes( '@' ) ? dotOrg : username;

				return contributorLists.coAuthored.push(
					`Co-authored-by: ${ name } <${ dotOrg }@git.wordpress.org>`
				);
			} )
			.filter( ( el ) => el );
	} );

	// Include findings so Ghostbuster HQ can be notified.
	contributorLists.hasGhostActivity = hasGhostActivity;

	debugValue( contributorLists );

	return contributorLists;
}

/**
 * Logs a value in debug mode.
 *
 * `core.debug()` serializes non-strings with `JSON.stringify()`, which turns a
 * Set into `{}`.
 *
 * @param {unknown} value The value to log.
 */
function debugValue( value ) {
	core.debug(
		JSON.stringify( value, ( key, item ) =>
			item instanceof Set ? [ ...item ] : item
		)
	);
}

/**
 * Checks whether an unlinked commit author email is a single, well-formed
 * address.
 *
 * @param {string} email The commit author email to validate.
 *
 * @return {boolean} true if the email is a single, well-formed address.
 */
function isWellFormedEmail( email ) {
	return (
		'string' === typeof email &&
		/^[\p{L}\p{M}\p{N}'_%+-]+(?:\.[\p{L}\p{M}\p{N}'_%+-]+)*@(?:[\p{L}\p{M}\p{N}](?:[\p{L}\p{M}\p{N}-]*[\p{L}\p{M}\p{N}])?\.)+[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N}-]*[\p{L}\p{M}\p{N}]$/u.test(
			email
		)
	);
}

/**
 * Gets the WordPress.org username from a `@git.wordpress.org` email.
 *
 * Commit authors and co-authors that GitHub can't match to an account, and
 * Trac ticket reporters, are collected by email, and these emails already name
 * the WordPress.org account.
 *
 * @param {string} email The email.
 *
 * @return {string|undefined} The lowercased username, or undefined for any other email.
 */
function getWPOrgSlugFromEmail( email ) {
	return email.match( /^(.+)@git\.wordpress\.org$/i )?.[ 1 ].toLowerCase();
}

/**
 * Checks if a user should be skipped.
 *
 * Bots, mannequins, and organizations are always skipped, since they can't
 * link a WordPress.org account.
 *
 * @param {Object} actor The author, with its `login` and GraphQL `__typename`.
 *
 * @return {boolean} true if the user should be skipped. false otherwise.
 */
function skipUser( actor ) {
	const { __typename, login: username } = actor;
	const skippedUsers = [
		'claude',
		'codecov',
		'coderabbitai',
		'Copilot',
		'copilot-pull-request-reviewer',
		'copilot-swe-agent',
		'cursoragent',
		'dependabot', // Here for backwards compatibility with old pull requests.
		'github-actions',
		'github-advanced-security',
	];

	if (
		'User' === __typename &&
		// GitHub resolves commit authors and co-authors that are apps to a `User` with a `[bot]` login.
		! username.endsWith( '[bot]' ) &&
		-1 === skippedUsers.indexOf( username ) &&
		! removedUsers.has( username.toLowerCase() ) &&
		! contributorAlreadyPresent( username )
	) {
		return false;
	}

	return true;
}

/**
 * Checks if a user has already been added to the list of contributors to receive props.
 *
 * Contributors should only appear in the props list once, even when contributing in multiple ways.
 *
 * @param {string} username The username to check.
 *
 * @return {boolean} true if the username is already in the list. false otherwise.
 */
function contributorAlreadyPresent( username ) {
	for ( const contributorType of contributorTypes ) {
		if ( contributors[ contributorType ].has( username ) ) {
			return true;
		}
	}
	return false;
}
