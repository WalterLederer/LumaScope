#pragma once

#include <QByteArray>
#include <QString>

class OsmAndHillshadeService
{
public:
    static bool readTilePng(
        const QString& databasePath,
        int zoom,
        int x,
        int y,
        int source,
        QByteArray& pngData,
        QString& errorMessage);
};
