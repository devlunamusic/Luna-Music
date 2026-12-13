# Luna Music Firestore Security Specification

## 1. Data Invariants
1. **Identity Isolation (PII & History):** A user's `/users/{userId}` profile, `/users/{userId}/likedTracks`, `/users/{userId}/playlists`, `/users/{userId}/searchHistory`, `/users/{userId}/streamHistory`, and `/users/{userId}/subscribedArtists` can ONLY be created, read, or written by the authenticated UID owner (`request.auth.uid == userId`) or an email-verified same-email owner (`request.auth.token.email_verified == true` matching `users/{userId}.email`).
2. **Email Account Registry Integrity:** `/emailAccounts/{emailHash}` cannot be listed. Only an authenticated user whose UID is already in `linkedUids` (or whose verified token email matches `email`) may read or update it, and creation requires matching `request.auth.uid`, `request.auth.token.email`, and honest `primaryVerified == (request.auth.token.email_verified == true)`. An unverified account cannot claim or read another UID's `/emailAccounts/{emailHash}` entry, nor can any update hijack `primaryUid` when `primaryVerified == true`.
3. **No Blanket List Scraping:** `/users` and `/emailAccounts` cannot be listed. Subcollection `allow list` rules explicitly enforce owner / verified-same-email owner checks on the bound `userId`.
4. **Master Gate on Playlist Tracks:** A document at `/users/{userId}/playlists/{playlistId}/tracks/{trackId}` cannot be created, updated, or deleted unless the parent playlist `/users/{userId}/playlists/{playlistId}` exists and belongs to `userId`.
5. **Immutable Ownership & Creation Timestamps:** `uid`, `trackId`/`playlistId`/`emailHash`, `email`, and `createdAt` (`== request.time` on create) are strictly immutable across updates. `updatedAt` must equal `request.time`.
6. **Strict Key & Size Enforcement:** Every write enforces `keys().hasAll(...)` + `keys().hasOnly(...)` on create, `affectedKeys().hasOnly(...)` on update, bounded string lengths and array limits matching `firebase-blueprint.json`, and valid ID regex `^[a-zA-Z0-9_\-]+$`.

## 2. Dirty Dozen Attack Payloads (Expected: PERMISSION_DENIED)
1. Unauthenticated read of `/users/uid1/likedTracks/track1` or `/emailAccounts/<hash>`.
2. Unverified email user (`email_verified: false`) attempting to read/update another UID's `/users/uid1` or existing `/emailAccounts/<hash>` via email match, or forging `primaryVerified: true` on create.
3. Cross-user read (`uid2` with different email reading `/users/uid1/streamHistory/track1`).
4. Cross-user write (`uid2` with different email creating `/users/uid1/searchHistory/track1`).
5. Identity spoofing (`uid1` creating `/users/uid1/likedTracks/t1` with `uid: "uid2"` or `/emailAccounts/<hash>` with mismatched `email`).
6. Shadow field injection (`uid1` creating `/users/uid1` with extra field `isAdmin: true`).
7. ID poisoning (`uid1` writing `/users/uid1/playlists/bad$id/with/slash` or 200-char ID, or non-64-hex `/emailAccounts/bad`).
8. Oversized payload (`uid1` writing a 500-char `title` exceeding `maxLength: 200`, or >10 entries in `linkedUids`).
9. Orphaned playlist track (`uid1` writing `/users/uid1/playlists/nonexistent/tracks/t1`).
10. Client-forged timestamp (`createdAt` != `request.time`).
11. Mutating immutable field on update (`uid1` changing `createdAt` or `uid` on `/users/uid1/playlists/pl1`, or hijacking verified `primaryUid` on `/emailAccounts/<hash>`).
12. Listing `/users`, listing `/emailAccounts`, or listing `/users/uid1/searchHistory` as `uid2`.
