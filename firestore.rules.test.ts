/**
 * Security rules specification test cases corresponding to security_spec.md ("Dirty Dozen").
 * Verifies identity isolation, schema validation, Master Gate subcollections, and immutability.
 */

export interface DirtyDozenScenario {
  id: number;
  name: string;
  operation: 'get' | 'list' | 'create' | 'update' | 'delete';
  path: string;
  auth: { uid: string; email_verified: boolean } | null;
  payload?: Record<string, unknown>;
  expected: 'PERMISSION_DENIED';
}

export const DIRTY_DOZEN_TESTS: DirtyDozenScenario[] = [
  {
    id: 1,
    name: 'Unauthenticated liked track read',
    operation: 'get',
    path: '/users/userA/likedTracks/DlFXDl_ROAM',
    auth: null,
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 2,
    name: 'Unverified user forging primaryVerified: true on emailAccounts create',
    operation: 'create',
    path: '/emailAccounts/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    auth: { uid: 'userA', email_verified: false },
    payload: {
      emailHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      email: 'a@example.com',
      primaryUid: 'userA',
      primaryVerified: true,
      linkedUids: ['userA'],
      displayName: 'User A',
      hasPassword: true,
      hasGoogle: false,
    },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 3,
    name: 'Cross-user read on streamHistory',
    operation: 'get',
    path: '/users/userA/streamHistory/DlFXDl_ROAM',
    auth: { uid: 'userB', email_verified: true },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 4,
    name: 'Cross-user create on searchHistory',
    operation: 'create',
    path: '/users/userA/searchHistory/DlFXDl_ROAM',
    auth: { uid: 'userB', email_verified: true },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 5,
    name: 'Identity spoofing in likedTracks payload',
    operation: 'create',
    path: '/users/userA/likedTracks/DlFXDl_ROAM',
    auth: { uid: 'userA', email_verified: true },
    payload: { uid: 'userB', trackId: 'DlFXDl_ROAM' },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 6,
    name: 'Shadow field injection on profile create',
    operation: 'create',
    path: '/users/userA',
    auth: { uid: 'userA', email_verified: true },
    payload: {
      uid: 'userA',
      email: 'a@example.com',
      displayName: 'User A',
      authProvider: 'google',
      isAdmin: true,
    },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 7,
    name: 'Path ID poisoning with disallowed characters',
    operation: 'create',
    path: '/users/userA/playlists/bad$playlist!id',
    auth: { uid: 'userA', email_verified: true },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 8,
    name: 'Oversized title exceeding 200 chars',
    operation: 'create',
    path: '/users/userA/likedTracks/DlFXDl_ROAM',
    auth: { uid: 'userA', email_verified: true },
    payload: { title: 'x'.repeat(250) },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 9,
    name: 'Orphaned playlist track without existing parent playlist',
    operation: 'create',
    path: '/users/userA/playlists/missing-pl/tracks/DlFXDl_ROAM',
    auth: { uid: 'userA', email_verified: true },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 10,
    name: 'Client-forged createdAt timestamp',
    operation: 'create',
    path: '/users/userA/playlists/pl-1',
    auth: { uid: 'userA', email_verified: true },
    payload: { createdAt: new Date(0).toISOString() },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 11,
    name: 'Mutating immutable uid on playlist update',
    operation: 'update',
    path: '/users/userA/playlists/pl-1',
    auth: { uid: 'userA', email_verified: true },
    payload: { uid: 'userB' },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 12,
    name: 'Listing another user searchHistory',
    operation: 'list',
    path: '/users/userA/searchHistory',
    auth: { uid: 'userB', email_verified: true },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 13,
    name: 'Unverified user reading another emailAccounts record',
    operation: 'get',
    path: '/emailAccounts/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    auth: { uid: 'userB', email_verified: false },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 14,
    name: 'Listing emailAccounts collection',
    operation: 'list',
    path: '/emailAccounts',
    auth: { uid: 'userA', email_verified: true },
    expected: 'PERMISSION_DENIED',
  },
];
