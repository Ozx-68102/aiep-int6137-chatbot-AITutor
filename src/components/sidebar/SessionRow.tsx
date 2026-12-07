import {Ellipsis, Pin} from 'lucide-react';
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
  useEffect,
  useRef,
  useState,
} from 'react';
import {createPortal} from 'react-dom';
import {translations} from '../../i18n/index.ts';
import {sessionTitle} from '../../session/empty.ts';
import type {Session} from '../../type/chat.ts';
import {type Locale} from '../../type/locale.ts';
import {ConfirmDelete} from './ConfirmDelete.tsx';
import {RenameSession} from './RenameSession.tsx';

/** 操作菜单通过 Portal 挂载至 document.body，按触发按钮的视口坐标计算定位。 */
function menuPointFor(button: HTMLButtonElement): {top: number; right: number} {
  const rect = button.getBoundingClientRect();
  return {
    top: rect.bottom + 4,
    right: window.innerWidth - rect.right,
  };
}

export function SessionRow({
  locale,
  session,
  active,
  fallbackTitle,
  onOpen,
  onRename,
  onDelete,
  onPin,
  rowRef,
}: {
  locale: Locale;
  session: Session;
  active: boolean;
  fallbackTitle: string;
  onOpen: () => void;
  onRename: (title: string) => Promise<boolean>;
  onDelete: () => Promise<boolean>;
  onPin: (pinned: boolean) => void;
  rowRef?: (node: HTMLLIElement | null) => void;
}) {
  const text = translations[locale];
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPoint, setMenuPoint] = useState<{top: number; right: number} | null>(null);
  const [renameOpen, setRenameOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  // 记录菜单先前是否处于展开状态，关闭时据此判断是否将焦点归还触发按钮（与 LanguageMenu 一致）。
  const wasOpenRef = useRef(false);

  function menuItems(): HTMLButtonElement[] {
    return Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [],
    );
  }

  useEffect(() => {
    if (!menuOpen) {
      return;
    }

    function closeOnOutsidePointer(event: PointerEvent) {
      const target = event.target as Node;
      if (menuRef.current?.contains(target) || buttonRef.current?.contains(target)) {
        return;
      }
      setMenuOpen(false);
    }

    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setMenuOpen(false);
      }
    }

    document.addEventListener('pointerdown', closeOnOutsidePointer);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePointer);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [menuOpen]);

  useEffect(() => {
    if (!menuOpen) {
      return;
    }
    function place() {
      const button = buttonRef.current;
      if (!button) {
        return;
      }
      setMenuPoint(menuPointFor(button));
    }
    document.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      document.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [menuOpen]);

  // 遵循 ARIA role="menu" 的焦点管理约定：展开时将焦点移入首个菜单项，关闭时归还给触发按钮。
  // 若用户点击重命名或删除打开了模态弹窗，焦点已移入新弹窗（既不在 body 也不在菜单内），
  // 下方的条件判断会保留新弹窗中的焦点而不将其移回触发按钮。
  useEffect(() => {
    if (menuOpen) {
      wasOpenRef.current = true;
      const items = menuItems();
      const target = items.at(0);
      if (target !== undefined) {
        target.focus();
      }
      return;
    }
    if (!wasOpenRef.current) {
      return;
    }
    wasOpenRef.current = false;
    // 浮层设为 inert 时浏览器可能将焦点重置回 body：仅在焦点落回 body 或仍停留在菜单内部时
    // 将焦点移回触发按钮；点击外部其他控件关闭菜单时保留目标控件上的焦点。
    const active = document.activeElement;
    if (
      active === null ||
      active === document.body ||
      (active instanceof Node && menuRef.current?.contains(active))
    ) {
      buttonRef.current?.focus();
    }
  }, [menuOpen]);

  // 方向键导航：上下键循环切换菜单项，Home/End 跳转首尾项；菜单仅有三项，无需实现首字母快速跳转。
  function onMenuKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const items = menuItems();
    if (items.length === 0) {
      return;
    }
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    let next: number;
    switch (event.key) {
      case 'ArrowDown':
        next = index < 0 ? 0 : (index + 1) % items.length;
        break;
      case 'ArrowUp':
        next = index < 0 ? items.length - 1 : (index - 1 + items.length) % items.length;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = items.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    items[next]?.focus();
  }

  function openMenu(event: MouseEvent<HTMLButtonElement>) {
    setMenuPoint(menuPointFor(event.currentTarget));
    setMenuOpen((open) => !open);
  }

  const rowClass = active
    ? 'group mb-1 flex items-center rounded-lg border border-primary bg-primary/10'
    : 'group mb-1 flex items-center rounded-lg border border-transparent transition-colors duration-150 ease-out hover:bg-base-content/5';
  const dotsShown = menuOpen || renameOpen || deleteOpen || active;
  const actionClass = dotsShown
    ? 'relative mr-1 shrink-0 opacity-100 transition-opacity duration-200 ease-out'
    : 'relative mr-1 shrink-0 opacity-0 transition-opacity duration-200 ease-out group-hover:opacity-100 group-focus-within:opacity-100';

  return (
    <li ref={rowRef} className={rowClass}>
      <button
        type="button"
        className="min-w-0 flex-1 truncate border-0 bg-transparent px-3 py-2 text-left"
        aria-current={active ? 'true' : undefined}
        onClick={onOpen}
      >
        {sessionTitle(session, fallbackTitle)}
      </button>
      {session.pinned ? <Pin aria-hidden="true" className="mr-1 size-3.5 shrink-0" /> : null}
      <div className={actionClass}>
        <button
          type="button"
          className="btn btn-ghost btn-sm btn-square text-inherit"
          ref={buttonRef}
          aria-label={text.sessionActions}
          aria-expanded={menuOpen}
          aria-haspopup="menu"
          onClick={openMenu}
        >
          <Ellipsis aria-hidden="true" className="size-4" />
        </button>
      </div>
      {createPortal(
        <div
          ref={menuRef}
          className={
            menuOpen
              ? 'fixed z-50 min-w-36 rounded-box border border-base-300 bg-base-100 shadow-lg'
              : 'fixed z-50 hidden'
          }
          style={menuPoint ? {top: menuPoint.top, right: menuPoint.right} : undefined}
          role="menu"
          aria-hidden={!menuOpen}
          inert={!menuOpen}
          onKeyDown={onMenuKeyDown}
        >
          <ul className="menu w-full p-1.5" role="none">
            <li role="none">
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  setRenameOpen(true);
                }}
              >
                {text.rename}
              </button>
            </li>
            <li role="none">
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  onPin(!session.pinned);
                }}
              >
                {session.pinned ? text.unpin : text.pin}
              </button>
            </li>
            <li role="none">
              <button
                type="button"
                role="menuitem"
                className="text-error"
                onClick={() => {
                  setMenuOpen(false);
                  setDeleteOpen(true);
                }}
              >
                {text.deleteSession}
              </button>
            </li>
          </ul>
        </div>,
        document.body,
      )}
      <RenameSession
        locale={locale}
        open={renameOpen}
        initialTitle={session.title ?? ''}
        error={dialogError}
        onCancel={() => {
          setDialogError(null);
          setRenameOpen(false);
        }}
        onConfirm={async (title) => {
          const saved = await onRename(title);
          if (saved) {
            setRenameOpen(false);
          } else {
            // 操作失败时保持弹窗打开，并在弹窗内展示错误提示。
            setDialogError(text.actionFailed);
          }
          return saved;
        }}
      />
      <ConfirmDelete
        locale={locale}
        open={deleteOpen}
        error={dialogError}
        onCancel={() => {
          setDialogError(null);
          setDeleteOpen(false);
        }}
        onConfirm={async () => {
          const removed = await onDelete();
          if (removed) {
            setDeleteOpen(false);
          } else {
            setDialogError(text.actionFailed);
          }
          return removed;
        }}
      />
    </li>
  );
}
