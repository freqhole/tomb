use serde_json::{json, Value};

use super::{Image, Operation, Paint, View};

pub fn operation(body: &Value) -> Result<Operation, &'static str> {
    let generation = || body["generation"].as_u64().ok_or("invalid generation");
    match body["op"].as_str() {
        Some("view") => Ok(Operation::View),
        Some("paint") => {
            let cells = body["cells"].as_array().ok_or("invalid paint batch")?;
            if cells.is_empty() || cells.len() > 512 {
                return Err("invalid paint batch");
            }
            let cells = cells
                .iter()
                .map(|cell| {
                    Ok(Paint {
                        x: usize::try_from(cell["x"].as_u64().ok_or("invalid cell")?)
                            .map_err(|_| "invalid cell")?,
                        y: usize::try_from(cell["y"].as_u64().ok_or("invalid cell")?)
                            .map_err(|_| "invalid cell")?,
                        color: cell["color"].as_str().ok_or("invalid cell")?.to_owned(),
                    })
                })
                .collect::<Result<Vec<_>, &'static str>>()?;
            Ok(Operation::PaintBatch {
                generation: generation()?,
                cells,
            })
        }
        Some("reset") => Ok(Operation::Reset {
            generation: generation()?,
            image: match body["image"].as_str() {
                Some("logo") => Image::Logo,
                Some("black") => Image::Black,
                _ => return Err("invalid image"),
            },
        }),
        Some("rename") => Ok(Operation::Rename {
            name: body["name"].as_str().ok_or("invalid name")?.to_owned(),
        }),
        _ => Err("invalid wall operation"),
    }
}

pub fn message(
    view: &View,
    previous: Option<&View>,
    notice: Option<&str>,
) -> Result<Value, super::BoardError> {
    let delta = previous
        .filter(|old| old.board.generation == view.board.generation)
        .map(|old| {
            view.board
                .cells
                .iter()
                .zip(&old.board.cells)
                .enumerate()
                .filter(|(_, (cell, previous))| cell != previous)
                .map(|(index, (cell, _))| {
                    json!({
                        "x": index % 64, "y": index / 64, "color": cell.color, "seq": cell.seq
                    })
                })
                .collect::<Vec<_>>()
        });
    let mut message =
        if let (Some(old), Some(cells)) = (previous, delta.filter(|cells| cells.len() <= 512)) {
            json!({
                "kind": "delta", "base": old.revision, "revision": view.revision,
                "generation": view.board.generation, "cells": cells,
            })
        } else {
            let mut snapshot = view.packed_snapshot()?;
            snapshot["kind"] = json!("snapshot");
            snapshot
        };
    message["name"] = json!(view.name);
    message["canPaint"] = json!(view.can_paint);
    message["canReset"] = json!(view.can_reset);
    message["canShare"] = json!(view.can_share);
    message["notice"] = json!(notice);
    Ok(message)
}
