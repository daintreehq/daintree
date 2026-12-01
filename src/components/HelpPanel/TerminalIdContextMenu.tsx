import { useRef, useState, type ReactNode } from "react";
import { Copy } from "lucide-react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuMeta,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { useEscapeStack } from "@/hooks/useEscapeStack";
import { copyTerminalId, terminalIdTail } from "@/lib/terminalIdCopy";

/**
 * An assistant tab's own right-click menu (#18308): its MCP terminal id, copied
 * raw, without selecting the tab. It opens only once there is an id to show, so
 * a vacant or stopped session gets nothing, and it closes if the id under it
 * changes. `resolve` reads an id the view doesn't hold yet, as the menu opens.
 *
 * The trigger stays mounted whether or not there is an id, so a session coming
 * up doesn't remount the tab under the pointer. The menu sits on the escape
 * stack while open: the panel's own Escape is taken at window capture, before
 * Radix would see the key.
 */
export function TerminalIdContextMenu({
  terminalId,
  resolve,
  testId,
  children,
}: {
  terminalId: string | null;
  resolve?: () => Promise<string | null>;
  testId: string;
  children: ReactNode;
}) {
  const [openFor, setOpenFor] = useState<string | null>(null);
  const [resolved, setResolved] = useState<string | null>(null);
  const readRef = useRef(0);
  // A read counts only while the caller still asks for one: a lane bound since
  // has its own gate, and a launch or restart there offers nothing.
  const shownId = terminalId ?? (resolve ? resolved : null);
  if (openFor !== null && openFor !== shownId) setOpenFor(null);
  const isOpen = openFor !== null && openFor === shownId;

  const close = () => {
    readRef.current += 1;
    setOpenFor(null);
    setResolved(null);
  };
  useEscapeStack(isOpen, close);

  const handleOpenChange = (open: boolean) => {
    if (!open) {
      close();
      return;
    }
    readRef.current += 1;
    if (terminalId) {
      setOpenFor(terminalId);
      return;
    }
    if (!resolve) return;
    const read = readRef.current;
    void resolve().then((id) => {
      if (read !== readRef.current || !id) return;
      setResolved(id);
      setOpenFor(id);
    });
  };

  return (
    <ContextMenu open={isOpen} onOpenChange={handleOpenChange}>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      {shownId && (
        <ContextMenuContent>
          <ContextMenuItem onSelect={() => copyTerminalId(shownId)} data-testid={testId}>
            <Copy data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
            Copy terminal ID
            <ContextMenuMeta className="font-mono">…{terminalIdTail(shownId)}</ContextMenuMeta>
          </ContextMenuItem>
        </ContextMenuContent>
      )}
    </ContextMenu>
  );
}
