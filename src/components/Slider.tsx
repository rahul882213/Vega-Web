import React from 'react';
import {AlertTriangle, RefreshCw} from 'lucide-react';
import {Post} from '../lib/providers/types';
import {useM3Colors} from '../theme/M3PaletteContext';
import {useVegaNavigation} from '../NavigationContext';
import useContentStore from '../lib/zustand/contentStore';
import {useHorizontalCarousel} from '../lib/hooks/useHorizontalCarousel';
import {CarouselArrowButton} from './CarouselArrowButton';

interface SliderProps {
  isLoading: boolean;
  title: string;
  posts: Post[];
  filter: string;
  providerValue?: string;
  isSearch?: boolean;
  error?: string | null;
  onRetry?: () => void;
}

export const Slider: React.FC<SliderProps> = ({
  isLoading,
  title,
  posts,
  filter,
  providerValue,
  isSearch = false,
  error = null,
  onRetry,
}) => {
  const colors = useM3Colors();
  const {navigate} = useVegaNavigation();
  const {provider} = useContentStore();
  const {
    containerRef,
    canScrollLeft,
    canScrollRight,
    updateScrollState,
    scrollByPage,
    handleKeyDown,
  } = useHorizontalCarousel(posts.length);

  const targetProvider = providerValue || provider.value;

  return (
    <div className="px-4 pt-3 pb-1 select-none">
      <div className="flex items-center justify-between mb-2.5">
        <h3
          className="text-lg font-semibold tracking-tight truncate pr-3"
          style={{color: colors.onSurface}}>
          {title}
        </h3>
        {filter !== 'recent' && (
          <button
            onClick={() =>
              navigate({
                name: 'ScrollList',
                params: {
                  title,
                  filter,
                  providerValue: targetProvider,
                  isSearch,
                },
              })
            }
            className="px-3 py-1 rounded-full text-xs font-semibold transition-colors hover:bg-white/10 cursor-pointer shrink-0"
            style={{color: colors.primary}}>
            See all
          </button>
        )}
      </div>

      {isLoading && posts.length === 0 ? (
        <div className="flex items-center gap-3 overflow-x-hidden py-1">
          {Array.from({length: 7}).map((_, idx) => (
            <div key={idx} className="w-[112px] shrink-0 animate-pulse">
              <div
                className="w-[112px] h-[166px] rounded-xl mb-2"
                style={{backgroundColor: colors.surfaceContainerHighest}}
              />
              <div
                className="w-20 h-3 rounded"
                style={{backgroundColor: colors.surfaceContainerHigh}}
              />
            </div>
          ))}
        </div>
      ) : error && posts.length === 0 ? (
        <div
          className="py-4 px-4 rounded-xl border flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3"
          style={{
            backgroundColor: colors.surfaceContainerLow,
            borderColor: colors.outlineVariant,
          }}>
          <div className="flex items-start gap-2.5 min-w-0">
            <AlertTriangle
              size={16}
              className="shrink-0 mt-0.5"
              style={{color: colors.error}}
            />
            <div className="min-w-0">
              <p
                className="text-xs font-semibold"
                style={{color: colors.onSurface}}>
                Failed to load {title}
              </p>
              <p
                className="text-[11px] line-clamp-2 mt-0.5"
                style={{color: colors.onSurfaceVariant}}>
                {error}
              </p>
            </div>
          </div>
          {onRetry && (
            <button
              onClick={onRetry}
              className="px-3.5 py-1.5 rounded-full text-xs font-semibold inline-flex items-center gap-1.5 shrink-0 cursor-pointer"
              style={{
                backgroundColor: colors.secondaryContainer,
                color: colors.onSecondaryContainer,
              }}>
              <RefreshCw size={12} />
              <span>Retry</span>
            </button>
          )}
        </div>
      ) : posts.length === 0 ? (
        <div className="py-5 px-4 rounded-xl border flex items-center justify-between gap-3"
          style={{
            backgroundColor: colors.surfaceContainerLow,
            borderColor: colors.outlineVariant,
          }}>
          <p className="text-xs" style={{color: colors.onSurfaceVariant}}>
            No content available for {title}
          </p>
          {onRetry && (
            <button
              onClick={onRetry}
              className="px-3 py-1 rounded-full text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
              style={{
                backgroundColor: colors.surfaceContainerHigh,
                color: colors.onSurface,
              }}>
              <RefreshCw size={12} />
              <span>Reload</span>
            </button>
          )}
        </div>
      ) : (
        <div
          className="relative group/carousel"
          onKeyDown={handleKeyDown}>
          <CarouselArrowButton
            direction="left"
            visible={canScrollLeft}
            onClick={() => scrollByPage('left')}
            verticalCenterClass="top-[83px]"
          />
          <div
            ref={containerRef}
            onScroll={updateScrollState}
            className="flex items-start gap-3 overflow-x-auto pb-2 no-scrollbar scroll-smooth snap-x md:snap-none">
            {posts.map((item, idx) => (
              <button
                key={`${item.link}-${idx}`}
                onClick={() =>
                  navigate({
                    name: 'Info',
                    params: {
                      link: item.link,
                      provider: item.provider || targetProvider,
                      poster: item.image,
                    },
                  })
                }
                className="w-[112px] shrink-0 snap-start text-left group cursor-pointer focus:outline-none">
                <div
                  className="w-[112px] h-[166px] rounded-xl overflow-hidden border transition-transform duration-200 group-hover:scale-[1.03]"
                  style={{
                    backgroundColor: colors.surfaceContainerHigh,
                    borderColor: 'rgba(255,255,255,0.06)',
                  }}>
                  {item.image ? (
                    <img
                      src={item.image}
                      alt={item.title}
                      loading="lazy"
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover"
                      onError={e => {
                        const img = e.currentTarget as HTMLImageElement;
                        if (!img.dataset.fallbackApplied) {
                          img.dataset.fallbackApplied = '1';
                          img.src =
                            'https://placehold.jp/24/262626/999999/300x450.png?text=Poster';
                        }
                      }}
                    />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center p-2 text-center text-xs opacity-50">
                      {item.title}
                    </div>
                  )}
                </div>
                <p
                  className="text-xs mt-1.5 line-clamp-2 leading-snug font-medium"
                  style={{color: colors.onSurface}}>
                  {item.title}
                </p>
              </button>
            ))}
          </div>
          <CarouselArrowButton
            direction="right"
            visible={canScrollRight}
            onClick={() => scrollByPage('right')}
            verticalCenterClass="top-[83px]"
          />
        </div>
      )}
    </div>
  );
};
