// Official Aceternity UI (`ui.aceternity.com/registry/3d-card.json`)
// adapted to respect Ailora motion intensity (`full/soft/off`) & fine pointers only.
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ElementType,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

const MouseEnterContext = createContext<
  [boolean, React.Dispatch<React.SetStateAction<boolean>>] | undefined
>(undefined);

export function CardContainer({
  children,
  className,
  containerClassName,
}: {
  readonly children?: ReactNode;
  readonly className?: string | undefined;
  readonly containerClassName?: string | undefined;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [isMouseEntered, setIsMouseEntered] = useState(false);
  const { reduced, intensity } = useAiloraMotion();
  const active = !reduced && intensity !== 'off';

  const handleMouseMove = (e: MouseEvent<HTMLDivElement>) => {
    if (!active || !containerRef.current) return;
    if (typeof window !== 'undefined' && !window.matchMedia('(pointer: fine)').matches) return;
    const { left, top, width, height } = containerRef.current.getBoundingClientRect();
    const div = intensity === 'soft' ? 28 : 14;
    const x = (e.clientX - left - width / 2) / div;
    const y = (top + height / 2 - e.clientY) / div;
    containerRef.current.style.transform = `rotateY(${x}deg) rotateX(${y}deg) scale3d(1.015, 1.015, 1.015)`;
  };

  const handleMouseEnter = () => {
    if (!active) return;
    setIsMouseEntered(true);
  };

  const handleMouseLeave = () => {
    setIsMouseEntered(false);
    if (containerRef.current) {
      containerRef.current.style.transform = 'rotateY(0deg) rotateX(0deg) scale3d(1, 1, 1)';
    }
  };

  return (
    <MouseEnterContext.Provider value={[isMouseEntered, setIsMouseEntered]}>
      <div className={cn('w-full', containerClassName)} style={{ perspective: '1000px' }}>
        <div
          ref={containerRef}
          onMouseEnter={handleMouseEnter}
          onMouseMove={handleMouseMove}
          onMouseLeave={handleMouseLeave}
          className={cn('relative w-full transition-transform duration-200 ease-out', className)}
          style={{ transformStyle: 'preserve-3d' }}
        >
          {children}
        </div>
      </div>
    </MouseEnterContext.Provider>
  );
}

export function CardBody({
  children,
  className,
}: {
  readonly children: ReactNode;
  readonly className?: string | undefined;
}) {
  return (
    <div
      className={cn(
        'w-full [transform-style:preserve-3d] [&>*]:[transform-style:preserve-3d]',
        className,
      )}
    >
      {children}
    </div>
  );
}

export function CardItem({
  as: Tag = 'div',
  children,
  className,
  translateX = 0,
  translateY = 0,
  translateZ = 0,
  rotateX = 0,
  rotateY = 0,
  rotateZ = 0,
  ...rest
}: {
  readonly as?: ElementType;
  readonly children: ReactNode;
  readonly className?: string | undefined;
  readonly translateX?: number | string;
  readonly translateY?: number | string;
  readonly translateZ?: number | string;
  readonly rotateX?: number | string;
  readonly rotateY?: number | string;
  readonly rotateZ?: number | string;
  readonly [key: string]: unknown;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [isMouseEntered] = useMouseEnter();
  const { reduced } = useAiloraMotion();

  useEffect(() => {
    if (!ref.current) return;
    if (isMouseEntered && !reduced) {
      ref.current.style.transform = `translateX(${translateX}px) translateY(${translateY}px) translateZ(${translateZ}px) rotateX(${rotateX}deg) rotateY(${rotateY}deg) rotateZ(${rotateZ}deg)`;
    } else {
      ref.current.style.transform =
        'translateX(0px) translateY(0px) translateZ(0px) rotateX(0deg) rotateY(0deg) rotateZ(0deg)';
    }
  }, [isMouseEntered, reduced, rotateX, rotateY, rotateZ, translateX, translateY, translateZ]);

  const Component = Tag as ElementType;
  return (
    <Component
      ref={ref}
      className={cn('transition-transform duration-200 ease-out', className)}
      {...rest}
    >
      {children}
    </Component>
  );
}

export function useMouseEnter() {
  const context = useContext(MouseEnterContext);
  if (context === undefined) {
    throw new Error('useMouseEnter must be used within a CardContainer');
  }
  return context;
}
