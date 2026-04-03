import { useEffect, useRef, useState } from 'react';

import type { WorkspaceFolder } from '../hooks/useExtensionMessages.js';
import { SettingsModal } from './SettingsModal.js';

interface PokemonOption {
  name: string;
  spriteUrl: string;
}

interface BottomToolbarProps {
  isEditMode: boolean;
  onOpenClaude: () => void;
  onToggleEditMode: () => void;
  onOpenFurniture: () => void;
  onAddSubAgent: (pokemon: string) => void;
  isDebugMode: boolean;
  onToggleDebugMode: () => void;
  alwaysShowOverlay: boolean;
  onToggleAlwaysShowOverlay: () => void;
  workspaceFolders: WorkspaceFolder[];
  externalAssetDirectories: string[];
  watchAllSessions: boolean;
  onToggleWatchAllSessions: () => void;
}

const POKEMON_OPTIONS: PokemonOption[] = [
  { name: 'porygon', spriteUrl: '/pokemon/porygon.png' },
  { name: 'magnemite', spriteUrl: '/pokemon/magnemite.png' },
  { name: 'voltorb', spriteUrl: '/pokemon/voltorb.png' },
  { name: 'cleffa', spriteUrl: '/pokemon/cleffa.png' },
  { name: 'nosepass', spriteUrl: '/pokemon/nosepass.png' },
  { name: 'mudkip', spriteUrl: '/pokemon/mudkip.png' },
  { name: 'eevee', spriteUrl: '/pokemon/eevee.png' },
  { name: 'pikachu', spriteUrl: '/pokemon/pikachu.png' },
  { name: 'jigglypuff', spriteUrl: '/pokemon/jigglypuff.png' },
  { name: 'togepi', spriteUrl: '/pokemon/togepi.png' },
  { name: 'emolga', spriteUrl: '/pokemon/emolga.png' },
  { name: 'mareep', spriteUrl: '/pokemon/mareep.png' },
  { name: 'cubchoo', spriteUrl: '/pokemon/cubchoo.png' },
  { name: 'litwick', spriteUrl: '/pokemon/litwick.png' },
  { name: 'phanpy', spriteUrl: '/pokemon/phanpy.png' },
  { name: 'skitty', spriteUrl: '/pokemon/skitty.png' },
];

const panelStyle: React.CSSProperties = {
  position: 'absolute',
  bottom: 10,
  left: 10,
  zIndex: 'var(--pixel-controls-z)',
  display: 'flex',
  alignItems: 'center',
  gap: 4,
  background: 'var(--pixel-bg)',
  border: '2px solid var(--pixel-border)',
  borderRadius: 0,
  padding: '4px 6px',
  boxShadow: 'var(--pixel-shadow)',
};

const btnBase: React.CSSProperties = {
  padding: '5px 10px',
  fontSize: '24px',
  color: 'var(--pixel-text)',
  background: 'var(--pixel-btn-bg)',
  border: '2px solid transparent',
  borderRadius: 0,
  cursor: 'pointer',
};

const btnActive: React.CSSProperties = {
  ...btnBase,
  background: 'var(--pixel-active-bg)',
  border: '2px solid var(--pixel-accent)',
};

export function BottomToolbar({
  isEditMode,
  onOpenClaude,
  onToggleEditMode,
  onOpenFurniture,
  onAddSubAgent,
  isDebugMode,
  onToggleDebugMode,
  alwaysShowOverlay,
  onToggleAlwaysShowOverlay,
  externalAssetDirectories,
  watchAllSessions,
  onToggleWatchAllSessions,
}: BottomToolbarProps) {
  const [hovered, setHovered] = useState<string | null>(null);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isPokemonPickerOpen, setIsPokemonPickerOpen] = useState(false);
  const [hoveredPokemon, setHoveredPokemon] = useState<number | null>(null);
  const pokemonPickerRef = useRef<HTMLDivElement>(null);

  // Close pokemon picker on outside click
  useEffect(() => {
    if (!isPokemonPickerOpen) return;
    const handleClick = (e: MouseEvent) => {
      if (pokemonPickerRef.current && !pokemonPickerRef.current.contains(e.target as Node)) {
        setIsPokemonPickerOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [isPokemonPickerOpen]);

  return (
    <div style={panelStyle}>
      <button
        onClick={() => onOpenClaude()}
        onMouseEnter={() => setHovered('agent')}
        onMouseLeave={() => setHovered(null)}
        style={{
          ...btnBase,
          padding: '5px 12px',
          background: hovered === 'agent' ? 'var(--pixel-agent-hover-bg)' : 'var(--pixel-agent-bg)',
          border: '2px solid var(--pixel-agent-border)',
          color: 'var(--pixel-agent-text)',
        }}
      >
        + Agent
      </button>
      <button
        onClick={onToggleEditMode}
        onMouseEnter={() => setHovered('edit')}
        onMouseLeave={() => setHovered(null)}
        style={
          isEditMode
            ? { ...btnActive }
            : {
                ...btnBase,
                background: hovered === 'edit' ? 'var(--pixel-btn-hover-bg)' : btnBase.background,
              }
        }
        title="Edit office layout"
      >
        Layout
      </button>
      <div ref={pokemonPickerRef} style={{ position: 'relative' }}>
        <button
          onClick={() => setIsPokemonPickerOpen((v) => !v)}
          onMouseEnter={() => setHovered('subagent')}
          onMouseLeave={() => setHovered(null)}
          style={{
            ...btnBase,
            padding: '5px 12px',
            background: hovered === 'subagent' || isPokemonPickerOpen ? '#3a2060' : '#2a1848',
            border: '2px solid #7c4dff',
            color: '#d0b0ff',
          }}
        >
          + Sub Agent
        </button>
        {isPokemonPickerOpen && (
          <div
            style={{
              position: 'absolute',
              bottom: '100%',
              left: 0,
              marginBottom: 4,
              background: 'var(--pixel-bg)',
              border: '2px solid #7c4dff',
              borderRadius: 0,
              boxShadow: 'var(--pixel-shadow)',
              padding: 6,
              zIndex: 'var(--pixel-controls-z)',
              display: 'grid',
              gridTemplateColumns: 'repeat(4, 1fr)',
              gap: 4,
              width: 320,
            }}
          >
            {POKEMON_OPTIONS.map((poke, i) => (
              <button
                key={poke.name}
                onClick={() => {
                  setIsPokemonPickerOpen(false);
                  onAddSubAgent(poke.name);
                }}
                onMouseEnter={() => setHoveredPokemon(i)}
                onMouseLeave={() => setHoveredPokemon(null)}
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  gap: 2,
                  padding: 4,
                  background: hoveredPokemon === i ? 'rgba(124, 77, 255, 0.2)' : 'transparent',
                  border: hoveredPokemon === i ? '1px solid #7c4dff' : '1px solid transparent',
                  borderRadius: 0,
                  cursor: 'pointer',
                }}
              >
                <img
                  src={poke.spriteUrl}
                  alt={poke.name}
                  width={48}
                  height={48}
                  style={{ imageRendering: 'pixelated' }}
                />
                <span
                  style={{
                    fontSize: '14px',
                    color: 'var(--pixel-text-dim)',
                    textTransform: 'capitalize',
                  }}
                >
                  {poke.name}
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
      <button
        onClick={() => {
          if (!isEditMode) onToggleEditMode();
          onOpenFurniture();
        }}
        onMouseEnter={() => setHovered('furniture')}
        onMouseLeave={() => setHovered(null)}
        style={{
          ...btnBase,
          background: hovered === 'furniture' ? 'var(--pixel-btn-hover-bg)' : btnBase.background,
        }}
        title="Place furniture"
      >
        Furniture
      </button>
      <div style={{ position: 'relative' }}>
        <button
          onClick={() => setIsSettingsOpen((v) => !v)}
          onMouseEnter={() => setHovered('settings')}
          onMouseLeave={() => setHovered(null)}
          style={
            isSettingsOpen
              ? { ...btnActive }
              : {
                  ...btnBase,
                  background:
                    hovered === 'settings' ? 'var(--pixel-btn-hover-bg)' : btnBase.background,
                }
          }
          title="Settings"
        >
          Settings
        </button>
        <SettingsModal
          isOpen={isSettingsOpen}
          onClose={() => setIsSettingsOpen(false)}
          isDebugMode={isDebugMode}
          onToggleDebugMode={onToggleDebugMode}
          alwaysShowOverlay={alwaysShowOverlay}
          onToggleAlwaysShowOverlay={onToggleAlwaysShowOverlay}
          externalAssetDirectories={externalAssetDirectories}
          watchAllSessions={watchAllSessions}
          onToggleWatchAllSessions={onToggleWatchAllSessions}
        />
      </div>
    </div>
  );
}
