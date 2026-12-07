import * as Tooltip from '@radix-ui/react-tooltip';
import type { ReactElement } from 'react';

interface IconHintProps {
  label: string;
  children: ReactElement;
  side?: 'top' | 'right' | 'bottom' | 'left';
  withinDialog?: boolean;
}

export function IconHint({ label, children, side = 'right', withinDialog = false }: IconHintProps): React.JSX.Element {
  return (
    <Tooltip.Provider delayDuration={250} skipDelayDuration={120}>
      <Tooltip.Root>
        {/* Dialog actions retain their visible label or accessible name without a hint on restored focus. */}
        <Tooltip.Trigger asChild onFocus={withinDialog ? event => event.preventDefault() : undefined}>{children}</Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Content className={`ent-icon-hint${withinDialog ? ' in-dialog' : ''}`} side={side} sideOffset={8} collisionPadding={8}>
            {label}
          </Tooltip.Content>
        </Tooltip.Portal>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}
