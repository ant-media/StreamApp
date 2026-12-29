// HLS.js resolves relative segment URLs without inheriting the playlist query.
export function configureHlsToken(config, streamUrl) {
    const playlist = new URL(streamUrl, document.baseURI);
    const token = playlist.searchParams.get("token");
    if (!token) {
        return;
    }

    const setup = config.xhrSetup;
    config.xhrSetup = function (xhr, url) {
        const request = new URL(url, playlist);
        if (request.origin === playlist.origin && !request.searchParams.has("token")) {
            request.searchParams.append("token", token);
            url = request.href;
            xhr.open("GET", url, true);
        }
        return setup?.call(this, xhr, url);
    };
}
