# Official product relationships

With a Starter, Pro or Business key, call `GET /v1/games/external/steam/1091500` or `GET /v1/games/external/xbox/BX3M8L83BBRW`. Pass the returned `data.id` to `GET /v1/games/{id}/relationships`. A preserved catalog ID resolves to the same response and `game_id` as its current canonical ID.

| Relation | Direction |
| --- | --- |
| `dlc_for` | Separately purchasable DLC → base game |
| `edition_of` | Edition → base game |
| `contains` | Edition or bundle → included game or DLC |

Store, namespace and ID identify each product. For example, Steam app and bundle IDs use different namespaces. An edition sold as a bundle can have both `edition_of` and `contains` edges. A DLC or edition needs a unique official base product for its parent edge. Confirmed bundle membership can have several base products. A catalog game with no verified edges returns an empty list.

An edge records US storefront evidence as of `checked_on`. Separate DLC purchase was verified on that date. Check each product's current store listing for purchase availability.

## Initial evidence checked on 2026-12-04

| Store product | Relationship evidence |
| --- | --- |
| Steam Phantom Liberty, app `2138330` | App details identifies the product as DLC, gives a separate purchase package `938169`, and lists `1091500` as `fullgame.appid`. [Steam listing](https://store.steampowered.com/app/2138330/) · [Steam app details](https://store.steampowered.com/api/appdetails?appids=2138330&cc=us) |
| Steam Ultimate Edition, bundle `32470` | Store Browse `GetItems` lists the base app `1091500` and the DLC app `2138330` as its full contents. The edition's only included game is the DLC's official parent. [Steam listing](https://store.steampowered.com/bundle/32470/) · [Steam Store Browse](https://api.steampowered.com/IStoreBrowseService/GetItems/v1/?input_json=%7B%22ids%22%3A%5B%7B%22bundleid%22%3A32470%7D%5D%2C%22context%22%3A%7B%22language%22%3A%22english%22%2C%22country_code%22%3A%22US%22%7D%7D) |
| Xbox Phantom Liberty, product `9NMJD11KCRL0` | Display Catalog records a standalone Purchase availability on a durable SKU and an `addOnParent` link to `BX3M8L83BBRW`. [Xbox listing](https://www.xbox.com/en-US/games/store/_/9NMJD11KCRL0) · [Microsoft Display Catalog](https://displaycatalog.mp.microsoft.com/v7.0/products?bigIds=9NMJD11KCRL0&market=US&languages=en-us) |
| Xbox Ultimate Edition, product `9P9G5WX8C0VH` | Display Catalog records an `Extends` link to base product `BX3M8L83BBRW`. The bundle SKU lists that product as primary and includes DLC product `9NMJD11KCRL0`. [Xbox listing](https://www.xbox.com/en-US/games/store/_/9P9G5WX8C0VH) · [Microsoft Display Catalog](https://displaycatalog.mp.microsoft.com/v7.0/products?bigIds=9P9G5WX8C0VH&market=US&languages=en-us) |
| Xbox Cyberpunk 2077 & Phantom Liberty Bundle, product `9PPKBQ18XR47` | Display Catalog lists the base game and the DLC as bundled SKUs. [Xbox listing](https://www.xbox.com/en-US/games/store/_/9PPKBQ18XR47) · [Microsoft Display Catalog](https://displaycatalog.mp.microsoft.com/v7.0/products?bigIds=9PPKBQ18XR47&market=US&languages=en-us) |
