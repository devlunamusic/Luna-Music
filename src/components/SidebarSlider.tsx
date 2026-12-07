import { Fragment } from 'react';
import { User as UserIcon, WifiOff } from 'lucide-react';
import type { User } from 'firebase/auth';
import type { PageId } from '../types/music';

interface SidebarSliderProps {
  activePage: PageId;
  searchOpen: boolean;
  onSelectPage: (page: PageId) => void;
  onOpenSearch: () => void;
  user: User | null;
  onOpenAuth: () => void;
  profileOpen: boolean;
  onToggleProfile: () => void;
  offlineMode?: boolean;
  onToggleOfflineMode?: () => void;
}


function NavHomeIcon() {
  return (
    <svg viewBox="0 0 24 24" className="w-[21px] h-[21px]" fill="currentColor" aria-hidden="true">
      <path d="M12 3.1a1 1 0 0 0-.68.26l-8.2 7.38a.9.9 0 0 0 .6 1.57h1.38v7.19A1.5 1.5 0 0 0 6.6 21h10.8a1.5 1.5 0 0 0 1.5-1.5v-7.19h1.38a.9.9 0 0 0 .6-1.57L18 8.15V5.2a.7.7 0 0 0-.7-.7h-1.6a.7.7 0 0 0-.7.7v.65l-2.32-2.09A1 1 0 0 0 12 3.1Z" />
    </svg>
  );
}

function NavSearchIcon() {
  return (
    <svg viewBox="0 0 24 24" className="w-[21px] h-[21px]" fill="currentColor" aria-hidden="true">
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M10.5 3a7.5 7.5 0 1 0 4.62 13.4l4.24 4.24a1.1 1.1 0 0 0 1.56-1.56l-4.24-4.24A7.5 7.5 0 0 0 10.5 3Zm-.1 3.1a.9.9 0 0 1 .9-.9 5.3 5.3 0 0 1 5.3 5.3.9.9 0 1 1-1.8 0 3.5 3.5 0 0 0-3.5-3.5.9.9 0 0 1-.9-.9Z"
      />
    </svg>
  );
}

function NavLibraryIcon() {
  return (
    <svg viewBox="0 0 24 24" className="w-[21px] h-[21px]" fill="currentColor" aria-hidden="true">
      <path d="M8.5 3.5A2.2 2.2 0 0 0 6.3 5.7v.6H5.8A2.3 2.3 0 0 0 3.5 8.6v11.1a.8.8 0 0 0 1.25.66l4.75-3.25 4.75 3.25a.8.8 0 0 0 1.25-.66V8.6a2.3 2.3 0 0 0-2.3-2.3h-.5v-.6a2.2 2.2 0 0 0-2.2-2.2h-2Z" />
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M9.8 3.5h5.7A2.5 2.5 0 0 1 18 6v12.1a.8.8 0 0 1-1.26.65l-.74-.52V6.6a1.1 1.1 0 0 0-1.1-1.1H8.7v-.8A1.2 1.2 0 0 1 9.8 3.5Z"
        opacity="0.7"
      />
    </svg>
  );
}

function NavHeartIcon() {
  return (
    <svg viewBox="0 0 24 24" className="w-[21px] h-[21px]" fill="currentColor" aria-hidden="true">
      <path d="M12 20.6a1.2 1.2 0 0 1-.76-.27C6.6 16.58 3 13.3 3 8.85A5.15 5.15 0 0 1 8.15 3.7c1.62 0 3.05.76 3.85 1.94A4.78 4.78 0 0 1 15.85 3.7 5.15 5.15 0 0 1 21 8.85c0 4.45-3.6 7.73-8.24 11.48a1.2 1.2 0 0 1-.76.27Z" />
    </svg>
  );
}

function NavPlaylistsIcon() {
  return (
    <svg viewBox="0 0 24 24" className="w-[21px] h-[21px]" fill="currentColor" aria-hidden="true">
      <rect x="3" y="5" width="11.5" height="2.6" rx="1.1" />
      <rect x="3" y="10" width="11.5" height="2.6" rx="1.1" />
      <rect x="3" y="15" width="7.5" height="2.6" rx="1.1" />
      <path d="M16.5 5.8a1 1 0 0 1 1-1h3.2a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1h-2.2v6.9a3 3 0 1 1-2-2.83V5.8Z" />
    </svg>
  );
}

function NavSettingsIcon() {
  return (
    <svg viewBox="0 0 24 24" className="w-[21px] h-[21px]" fill="currentColor" aria-hidden="true">
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M10.45 2.55a1.6 1.6 0 0 1 3.1 0l.32 1.48c.55.16 1.07.38 1.56.65l1.28-.82a1.6 1.6 0 0 1 2.2 2.2l-.82 1.28c.27.49.49 1.01.65 1.56l1.48.32a1.6 1.6 0 0 1 0 3.1l-1.48.32a7.2 7.2 0 0 1-.65 1.56l.82 1.28a1.6 1.6 0 0 1-2.2 2.2l-1.28-.82c-.49.27-1.01.49-1.56.65l-.32 1.48a1.6 1.6 0 0 1-3.1 0l-.32-1.48a7.2 7.2 0 0 1-1.56-.65l-1.28.82a1.6 1.6 0 0 1-2.2-2.2l.82-1.28a7.2 7.2 0 0 1-.65-1.56l-1.48-.32a1.6 1.6 0 0 1 0-3.1l1.48-.32c.16-.55.38-1.07.65-1.56l-.82-1.28a1.6 1.6 0 0 1 2.2-2.2l1.28.82c.49-.27 1.01-.49 1.56-.65l.32-1.48ZM12 9.2a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 0 0 0-5.6Z"
      />
    </svg>
  );
}

const NAV_ITEMS: Array<{ id: PageId | 'search'; label: string; renderIcon: () => React.ReactNode }> = [
  { id: 'home', label: 'Home', renderIcon: () => <NavHomeIcon /> },
  { id: 'search', label: 'Search', renderIcon: () => <NavSearchIcon /> },
  { id: 'playlists', label: 'Playlists', renderIcon: () => <NavPlaylistsIcon /> },
  { id: 'liked', label: 'Liked', renderIcon: () => <NavHeartIcon /> },
  { id: 'library', label: 'Library', renderIcon: () => <NavLibraryIcon /> },
  { id: 'settings', label: 'Settings', renderIcon: () => <NavSettingsIcon /> },
];

export function SidebarSlider({
  activePage,
  searchOpen,
  onSelectPage,
  onOpenSearch,
  user,
  onOpenAuth: _onOpenAuth,
  profileOpen,
  onToggleProfile,
  offlineMode = false,
  onToggleOfflineMode,
}: SidebarSliderProps) {
  const initial = (user?.displayName || user?.email || 'U').trim().charAt(0).toUpperCase();

  return (
    <aside
      aria-label="Primary navigation"
      className="h-full w-[46px] bg-black flex flex-col justify-between items-center pt-0 pb-0 shrink-0 select-none"
    >
      {/* Top App Icon + Nav Rail */}
      <div className="flex flex-col items-center gap-2.5 w-full">
        <button
          type="button"
          onClick={() => onSelectPage('home')}
          title="Luna Music"
          aria-label="Luna Music Home"
          className="w-9 h-8 rounded-lg flex items-center justify-center hover:bg-[#1F1F1F] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60"
        >
          <img src="/luna-icon.ico" alt="Luna Music" className="w-7 h-7 object-contain" />
        </button>

        <nav className="w-full flex flex-col items-center gap-1.5">
          {NAV_ITEMS.map((item) => {
            const isSearch = item.id === 'search';
            const isActive = isSearch ? searchOpen : !searchOpen && activePage === item.id;
            return (
              <Fragment key={item.id}>
                <button
                  type="button"
                  onClick={() => {
                    if (isSearch) {
                      onOpenSearch();
                    } else {
                      onSelectPage(item.id as PageId);
                    }
                  }}
                  title={item.label}
                  aria-label={item.label}
                  aria-current={isActive ? 'page' : undefined}
                  className={`w-9 h-9 rounded-lg flex items-center justify-center transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60 ${
                    isActive
                      ? 'bg-[#1F1F1F] text-white'
                      : 'text-[#9E9E9E] hover:text-white hover:bg-[#161616]'
                  }`}
                >
                  {item.renderIcon()}
                </button>

                {item.id === 'library' && (
                  <button
                    type="button"
                    onClick={onToggleOfflineMode}
                    title={
                      offlineMode
                        ? 'Offline Mode (Active) • Click to go online'
                        : 'Offline Mode • Click to play from offline cache'
                    }
                    aria-label={offlineMode ? 'Turn off Offline Mode' : 'Turn on Offline Mode'}
                    className={`relative w-9 h-9 rounded-lg flex items-center justify-center transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60 ${
                      offlineMode
                        ? 'bg-[#1F1F1F] text-white hover:bg-[#282828]'
                        : 'text-[#9E9E9E] hover:text-white hover:bg-[#161616]'
                    }`}
                  >
                    <WifiOff className="w-[19px] h-[19px]" />
                    {offlineMode && (
                      <span
                        className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-white ring-1 ring-black"
                        title="Offline Mode Active"
                      />
                    )}
                  </button>
                )}
              </Fragment>
            );
          })}
        </nav>
      </div>


      {/* Bottom-left User Profile Slot aligned horizontally with the 74px floating miniplayer */}
      <div className="h-[74px] w-full flex items-center justify-center shrink-0">
        <button
          type="button"
          onClick={onToggleProfile}
          title={
            user
              ? `${user.displayName || user.email || 'Profile'} • Listening Stats`
              : 'User Profile & Listening Stats'
          }
          aria-label="User Profile and Listening Stats"
          aria-expanded={profileOpen}
          className={`relative w-9 h-9 rounded-lg flex items-center justify-center transition-all duration-150 cursor-pointer overflow-hidden focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 ${
            profileOpen
              ? 'bg-[#222222] text-white ring-1 ring-white/20'
              : user
                ? 'bg-[#181818] text-white hover:bg-[#222222]'
                : 'bg-[#141414] text-[#A0A0A0] hover:text-white hover:bg-[#1E1E1E]'
          }`}
        >
          {user ? (
            <span className="text-sm font-semibold text-white/95 leading-none select-none">
              {initial}
            </span>
          ) : (
            <UserIcon className="w-4 h-4" />
          )}
          {user && (
            <span
              className="absolute bottom-1 right-1 w-2 h-2 rounded-full bg-emerald-500 ring-1 ring-black"
              title="Online"
            />
          )}
        </button>
      </div>
    </aside>
  );
}
