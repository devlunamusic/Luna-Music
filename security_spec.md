# Luna Music Firestore Security Specification

## 1. Data Invariants
1. **Identity Isolation (PII & History):** A user's `/users/{userId}` profile, `/users/{userId}/likedTracks`, `/users/{userId}/playlists`, `/users/{userId}/searchHistory`, and `/users/{userId}/streamHistory` can ONLY be read or written by the verified owner (`request.auth.uid == userId && request.auth.token.email_verified == true`).
2. **No Blanket List Scraping:** `/users` cannot be listed. Subcollection `allow list` rules explicitly verify `resource.data.uid == request.auth.uid` alongside owner path checks.
3. **Master Gate on Playlist Tracks:** A document at `/users/{userId}/playlists/{playlistId}/tracks/{trackId}` cannot be created, updated, or deleted unless the parent playlist `/users/{userId}/playlists/{playlistId}` exists and belongs to `request.auth.uid`.
4. **Immutable Ownership & Creation Timestamps:** `uid`, `trackId`/`playlistId`, and `createdAt` (`== request.time` on create) are strictly immutable across updates. `updatedAt` must equal `request.time`.
5. **Strict Key & Size Enforcement:** Every write enforces `keys().hasAll(...)` + `keys().hasOnly(...)` on create, `affectedKeys().hasOnly(...)` on update, bounded string lengths matching `firebase-blueprint.json`, and valid ID regex `^[a-zA-Z0-9_\-]+$`.

## 2. Dirty Dozen Attack Payloads (Expected: PERMISSION_DENIED)
1. Unauthenticated read of `/users/uid1/likedTracks/track1`.
2. Unverified email user (`email_verified: false`) attempting write to `/users/uid1`.
3. Cross-user read (`uid2` reading `/users/uid1/streamHistory/track1`).
4. Cross-user write (`uid2` creating `/users/uid1/searchHistory/track1`).
5. Identity spoofing (`uid1` creating `/users/uid1/likedTracks/t1` with `uid: "uid2"`).
6. Shadow field injection (`uid1` creating `/users/uid1` with extra field `isAdmin: true`).
7. ID poisoning (`uid1` writing `/users/uid1/playlists/bad$id/with/slash` or 200-char ID).
8. Oversized payload (`uid1` writing a 500-char `title` exceeding `maxLength: 200`).
9. Orphaned playlist track (`uid1` writing `/users/uid1/playlists/nonexistent/tracks/t1`).
10. Client-forged timestamp (`createdAt` != `request.time`).
11. Mutating immutable field on update (`uid1` changing `createdAt` or `uid` on `/users/uid1/playlists/pl1`).
12. Listing `/users` collection or listing `/users/uid1/searchHistory` as `uid2`.
