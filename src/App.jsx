import { lazy, Suspense } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { SiteFooter } from './components/SiteFooter.jsx';
import { SiteHeader } from './components/SiteHeader.jsx';
import { HomePage } from './pages/HomePage.jsx';
import { ConsultationPage } from './pages/ConsultationPage.jsx';
import { EstimatePage } from './pages/EstimatePage.jsx';
import { PrivacyPolicyPage } from './pages/PrivacyPolicyPage.jsx';
import { GalleryPage } from './pages/GalleryPage.jsx';
import { WarrantyPage } from './pages/WarrantyPage.jsx';

// Lazy-load AdminPage — keeps Supabase and admin code out of the public visitor bundle
const AdminPage = lazy(() => import('./pages/AdminPage.jsx').then((m) => ({ default: m.AdminPage })));
// The phone version of the portal: a small page of its own, so phones never load the desktop admin panel.
const MobilePage = lazy(() => import('./pages/MobilePage.jsx').then((m) => ({ default: m.MobilePage })));

// The touchscreen in the shop: the board and the steps only, nothing from the office.
const ShopPage = lazy(() => import('./pages/ShopPage.jsx').then((m) => ({ default: m.ShopPage })));

function HomeRoute() {
  return (
    <>
      <SiteHeader />
      <main id="main-content">
        <HomePage />
      </main>
      <SiteFooter />
    </>
  );
}

export default function App() {
  return (
    <Routes>
      <Route path="/" element={<HomeRoute />} />
      <Route path="/request-a-design-consultation" element={<ConsultationPage />} />
      <Route path="/request-design-estimate" element={<EstimatePage />} />
      <Route path="/privacy-policy" element={<PrivacyPolicyPage />} />
      <Route path="/warranty" element={<WarrantyPage />} />
      <Route path="/our-work" element={<GalleryPage />} />
      <Route path="/admin" element={<Suspense fallback={null}><AdminPage /></Suspense>} />
      <Route path="/mobile/*" element={<Suspense fallback={null}><MobilePage /></Suspense>} />
      <Route path="/shop" element={<Suspense fallback={null}><ShopPage /></Suspense>} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
