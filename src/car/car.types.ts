export interface CarSearchItem {
  id: string;
  ownerId: string;
  brand: string;
  model: string;
  year: number;
  fuelType: string;
  transmission: string;
  seats: number;
  description: string | null;
  pricePerDay: number;
  deposit: number;
  address: string;
  lat: number;
  lng: number;
  mainPhoto: string | null;
  averageRating: number | null;
}

export interface SearchCarsResponse {
  cars: CarSearchItem[];
  total: number;
}
