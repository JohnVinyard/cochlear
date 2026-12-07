import { useEffect, useRef, useState } from 'react';
import { Link, NavLink, useLocation } from 'react-router';
import { logOut } from './auth';
import { RecordButton } from './score/RecordButton';
import { useScore } from './score/store';
import { setTheme, useTheme } from './theme';

/** Below this width the links live in a drawer (keep in step with styles/header.css) */
const DRAWER_QUERY = '(max-width: 1199px)';

/** "Score" in the nav, with a red dot while recording */
const ScoreLink = () => {
    const { recording } = useScore();
    return (
        <NavLink to="/score" title={recording ? 'Recording what you play' : undefined}>
            Score{recording && <span className="rec" aria-label=" (recording)"> ●</span>}
        </NavLink>
    );
};

/** Switches between light and dark; shows what you'd switch to */
const ThemeToggle = () => {
    const theme = useTheme();
    const next = theme === 'dark' ? 'light' : 'dark';
    const label = `Switch to ${next} theme`;
    return (
        <button type="button" className="theme-toggle" aria-label={label} title={label} onClick={() => setTheme(next)}>
            {next === 'dark' ? (
                // moon
                <svg viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M13.5 9.6A5.75 5.75 0 0 1 6.4 2.5a5.75 5.75 0 1 0 7.1 7.1Z" fill="currentColor" />
                </svg>
            ) : (
                // sun
                <svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                    <circle cx="8" cy="8" r="3" fill="currentColor" stroke="none" />
                    <path d="M8 1v1.5M8 13.5V15M1 8h1.5M13.5 8H15M3.05 3.05l1.06 1.06M11.89 11.89l1.06 1.06M3.05 12.95l1.06-1.06M11.89 4.11l1.06-1.06" />
                </svg>
            )}
        </button>
    );
};

/**
 * The site header.  On desktop it's one row; on tablets and phones the links
 * move into a drawer behind a menu button (styles/header.css).
 */
export const Header = ({ email }: { email: string | null }) => {
    const [open, setOpen] = useState(false);
    const { pathname } = useLocation();
    const nav = useRef<HTMLElement>(null);
    const toggle = useRef<HTMLButtonElement>(null);

    // close on navigation
    useEffect(() => setOpen(false), [pathname]);

    // close if the window grows past the drawer breakpoint
    useEffect(() => {
        const query = window.matchMedia(DRAWER_QUERY);
        const onChange = () => { if (!query.matches) setOpen(false); };
        query.addEventListener('change', onChange);
        return () => query.removeEventListener('change', onChange);
    }, []);

    // while open: lock the page's scroll, focus the first link, close on Escape
    useEffect(() => {
        if (!open) return;
        document.body.classList.add('nav-open');
        nav.current?.querySelector<HTMLElement>('a, button')?.focus();
        const onKey = (e: KeyboardEvent) => {
            if (e.key !== 'Escape') return;
            setOpen(false);
            toggle.current?.focus();
        };
        document.addEventListener('keydown', onKey);
        return () => {
            document.body.classList.remove('nav-open');
            document.removeEventListener('keydown', onKey);
        };
    }, [open]);

    return (
        <header className="site-header">
            <Link to="/" className="brand">
                <span className="brand-logo" aria-hidden="true" />cochlear
            </Link>
            <nav id="site-nav" ref={nav} className={open ? 'site-nav open' : 'site-nav'} aria-label="Main">
                <div className="nav-group nav-primary">
                    <NavLink to="/sounds" end>Sounds</NavLink>
                    <NavLink to="/annotations" end>Annotations</NavLink>
                    <NavLink to="/annotation-schemas" end>Schemas</NavLink>
                    <NavLink to="/favorites">Favorites</NavLink>
                    <ScoreLink />
                    <NavLink to="/api-docs">API</NavLink>
                    <NavLink to="/labs" end>Labs</NavLink>
                </div>
                <div className="nav-group nav-account">
                    <NavLink to="/me" className="nav-email" title={email ?? undefined}>{email ?? 'Me'}</NavLink>
                    <NavLink to="/api-keys">API keys</NavLink>
                    <button className="link" onClick={() => logOut()}>Sign out</button>
                </div>
            </nav>
            <div className="nav-group nav-actions">
                <ThemeToggle />
                <RecordButton />
                <button
                    ref={toggle}
                    type="button"
                    className="nav-toggle"
                    aria-controls="site-nav"
                    aria-expanded={open}
                    aria-label={open ? 'Close menu' : 'Open menu'}
                    onClick={() => setOpen(!open)}
                >
                    <span className="nav-toggle-bars" aria-hidden="true" />
                </button>
            </div>
            <button
                type="button"
                className={open ? 'nav-scrim open' : 'nav-scrim'}
                tabIndex={-1}
                aria-hidden="true"
                onClick={() => setOpen(false)}
            />
        </header>
    );
};
