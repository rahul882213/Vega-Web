import {create} from 'zustand';
import {Post} from '../providers/types';

export interface Hero {
  heroes: Post[];
  heroProviderValue: string;
  setHeroes: (heroes: Post[], providerValue?: string) => void;
}

const useHeroStore = create<Hero>((set, get) => ({
  heroes: [],
  heroProviderValue: '',
  setHeroes: (heroes, providerValue = '') => {
    const prev = get().heroes;
    const prevProvider = get().heroProviderValue;
    if (
      prevProvider === providerValue &&
      (prev === heroes ||
        (prev.length === heroes.length &&
          prev.every(
            (item, idx) =>
              item.link === heroes[idx]?.link &&
              item.title === heroes[idx]?.title &&
              item.image === heroes[idx]?.image,
          )))
    ) {
      return;
    }
    set({heroes, heroProviderValue: providerValue});
  },
}));

export default useHeroStore;
