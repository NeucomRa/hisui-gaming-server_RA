
const LogHelper = require("../loghelper");
const fs = require("node:fs");
const path = require("node:path");

const IMAGE_EXTENSIONS = new Set([
    ".png", ".jpg", ".jpeg", ".gif",
    ".webp", ".svg", ".avif", ".bmp", ".ico",
]);

function loadEmojis(emojisDirectory) {
    LogHelper.log(`Loading emojis from ${emojisDirectory}.`);

    const emojiIndex = { all: {} };

    let categories;

    try {
        categories = fs.readdirSync(emojisDirectory, {
            withFileTypes: true,
        });
    } catch (error) {
        // The emojis folder is not part of the repository, so a fresh checkout does not have it.
        // That is not a reason to refuse to start.
        if (error.code === 'ENOENT') {
            LogHelper.warn(
                `Emojis directory "${emojisDirectory}" does not exist. Starting without emojis.`
            );
            return emojiIndex;
        }
        LogHelper.error(
            `Failed to read emojis directory "${emojisDirectory}": ${error.message}`
        );
        throw error;
    }

    for (const category of categories) {
        const categoryPath = path.join(emojisDirectory, category.name);

        if (!category.isDirectory()) {
            LogHelper.warn(`Unexpected entry "${categoryPath}". Expected a directory. Skipping.`);
            continue;
        }

        const categoryIndex = emojiIndex[category.name] = {};

        let files;

        try {
            files = fs.readdirSync(categoryPath, {
                withFileTypes: true,
            });
        } catch (error) {
            LogHelper.error(
                `Failed to read category "${category.name}": ${error.message}`
            );
            continue;
        }

        for (const file of files) {
            const filePath = path.join(categoryPath, file.name);
			const relativeEmojiPath = path.relative(emojisDirectory, filePath);
            if (!file.isFile()) {
                LogHelper.warn(`Unexpected entry "${filePath}". Expected an image file. Skipping.`);
                continue;
            }

            const extension = path.extname(file.name).toLowerCase();

            if (!IMAGE_EXTENSIONS.has(extension)) {
                LogHelper.warn(`Unsupported file "${filePath}". Skipping.`);
                continue;
            }

            const emojiName = path.parse(file.name).name;

            if (Object.hasOwn(categoryIndex, emojiName)) {
                LogHelper.warn(
                    `Duplicate emoji "${emojiName}" in category "${category.name}". Skipping.`
                );
                continue;
            }

            categoryIndex[emojiName] = relativeEmojiPath;

            if (Object.hasOwn(emojiIndex.all, emojiName)) {
                LogHelper.warn(
                    `Duplicate emoji "${emojiName}" across categories. Keeping first occurrence in "all".`
                );
            } else {
                emojiIndex.all[emojiName] = relativeEmojiPath;
            }
        }
    }

    LogHelper.log(
        `Loaded ${Object.keys(emojiIndex.all).length} emojis from ${Object.keys(emojiIndex).length - 1} categories.`
    );

    return emojiIndex;
}

module.exports = { loadEmojis };
