// Resolve relative to the deployed application, including any reverse proxy prefix.
const target = new URL(document.querySelector("a").href);
target.search = location.search;
target.hash = location.hash;
const params = target.searchParams;
const alias = target.pathname.endsWith("/conference.html") ? "roomId" : "name";
if (!params.get("id") && params.get(alias)) params.set("id", params.get(alias));
location.replace(target.href);
