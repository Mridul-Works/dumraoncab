import type { MetadataRoute } from "next";
import { services, site } from "@/lib/site";
import { getCatalog } from "@/lib/catalog";

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const { routes } = await getCatalog();
  const lastModified = new Date();

  const staticPages: MetadataRoute.Sitemap = [
    { url: site.url, lastModified, changeFrequency: "weekly", priority: 1 },
    { url: `${site.url}/booking`, lastModified, changeFrequency: "weekly", priority: 0.9 },
    { url: `${site.url}/services`, lastModified, changeFrequency: "monthly", priority: 0.8 },
    { url: `${site.url}/fleet`, lastModified, changeFrequency: "monthly", priority: 0.8 },
    { url: `${site.url}/routes`, lastModified, changeFrequency: "monthly", priority: 0.8 },
    { url: `${site.url}/about`, lastModified, changeFrequency: "monthly", priority: 0.6 },
    { url: `${site.url}/contact`, lastModified, changeFrequency: "monthly", priority: 0.6 },
    { url: `${site.url}/privacy`, lastModified, changeFrequency: "yearly", priority: 0.3 },
    { url: `${site.url}/terms`, lastModified, changeFrequency: "yearly", priority: 0.3 },
  ];

  const servicePages: MetadataRoute.Sitemap = services.map((s) => ({
    url: `${site.url}/services/${s.slug}`,
    lastModified,
    changeFrequency: "monthly",
    priority: 0.7,
  }));

  const routePages: MetadataRoute.Sitemap = routes.map((r) => ({
    url: `${site.url}/routes/${r.slug}`,
    lastModified,
    changeFrequency: "monthly",
    priority: 0.7,
  }));

  return [...staticPages, ...servicePages, ...routePages];
}
