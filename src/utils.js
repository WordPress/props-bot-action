import * as core from '@actions/core';
import * as github from '@actions/github';

/**
 * Gets the User-Agent that identifies this action to WordPress.org.
 *
 * @return {string} The User-Agent, naming the repository the action runs in.
 */
export function userAgent() {
	return `Props Bot: ${ github.context.repo.owner }/${ github.context.repo.repo }`;
}

/**
 * Get WordPress.org user data for a list of GitHub usernames.
 *
 * @param {Array} githubUsers
 * @return {Promise<Array>} The WordPress.org user data.
 * @throws {Error} When the lookup fails.
 */
export async function getWPOrgData( githubUsers ) {
	// Collect WordPress.org usernames
	const dotorgGHApi =
		'https://profiles.wordpress.org/wp-json/wporg-github/v1/lookup/';

	return fetch( dotorgGHApi, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'User-Agent': userAgent(),
		},
		body: JSON.stringify( { github_user: githubUsers } ),
	} ).then( ( response ) => {
		// An error response would otherwise read as nobody having linked their accounts.
		if ( ! response.ok ) {
			throw new Error(
				`Could not look up the WordPress.org accounts: HTTP ${ response.status }`
			);
		}
		return response.json();
	} );
}

/**
 * Checks whether a WordPress.org account exists.
 *
 * @param {string} slug The WordPress.org username.
 *
 * @return {Promise<boolean|null>} true if the account exists, false if it doesn't, and null if the check fails.
 */
export async function wpOrgUserExists( slug ) {
	try {
		const response = await fetch(
			`https://profiles.wordpress.org/${ encodeURIComponent( slug ) }/`,
			{
				method: 'HEAD',
				headers: {
					'User-Agent': userAgent(),
				},
			}
		);

		if ( ! response.ok && 404 !== response.status ) {
			core.warning(
				`Could not check the WordPress.org account ${ slug }: HTTP ${ response.status }`
			);
			return null;
		}

		return response.ok;
	} catch ( e ) {
		core.warning(
			`Could not check the WordPress.org account ${ slug }: ${ e.message }`
		);
		return null;
	}
}
