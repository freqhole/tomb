use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde_json::Value;

const SIZE: usize = 64;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const SEED_SALT: u32 = 0x9e37_79b9;
const ZERO_STATE: u32 = 0xa341_316c;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Image {
    Logo,
    Black,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cell {
    pub color: String,
    pub seq: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Board {
    pub generation: u64,
    pub seed: u32,
    pub cells: Vec<Cell>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BoardError {
    Generation,
    Coordinates,
    Color,
    Sequence,
    Batch,
    Logo,
}

impl Board {
    pub fn new(image: Image, generation: u64, seed: u32) -> Result<Self, BoardError> {
        if generation > MAX_SAFE_INTEGER {
            return Err(BoardError::Generation);
        }
        let luma: Vec<String> =
            serde_json::from_str(include_str!("luma.json")).map_err(|_| BoardError::Logo)?;
        let stops = gradient(seed);
        if luma.len() != SIZE
            || luma.iter().any(|row| {
                row.len() != SIZE * 2
                    || !row
                        .bytes()
                        .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
            })
        {
            return Err(BoardError::Logo);
        }
        let luma = (0..SIZE * SIZE)
            .map(|index| {
                let start = (index % SIZE) * 2;
                u8::from_str_radix(&luma[index / SIZE][start..start + 2], 16)
                    .map_err(|_| BoardError::Logo)
            })
            .collect::<Result<Vec<_>, _>>()?;
        let cells = (0..SIZE * SIZE)
            .map(|index| Cell {
                color: match image {
                    Image::Black => "#000000".to_owned(),
                    Image::Logo => colorize(luma[index], &stops),
                },
                seq: 0,
            })
            .collect();
        Ok(Self {
            generation,
            seed,
            cells,
        })
    }

    pub fn reset(&mut self, image: Image, seed: u32) -> Result<(), BoardError> {
        let generation = self
            .generation
            .checked_add(1)
            .ok_or(BoardError::Generation)?;
        *self = Self::new(image, generation, seed)?;
        Ok(())
    }

    pub fn paint(
        &mut self,
        generation: u64,
        x: usize,
        y: usize,
        color: &str,
        seq: u64,
    ) -> Result<(), BoardError> {
        if generation != self.generation {
            return Err(BoardError::Generation);
        }
        if x >= SIZE || y >= SIZE {
            return Err(BoardError::Coordinates);
        }
        if color.len() != 7
            || !color.starts_with('#')
            || !color.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit)
        {
            return Err(BoardError::Color);
        }
        if seq == 0 || seq > MAX_SAFE_INTEGER {
            return Err(BoardError::Sequence);
        }
        let cell = &mut self.cells[y * SIZE + x];
        if seq > cell.seq {
            *cell = Cell {
                color: color.to_ascii_lowercase(),
                seq,
            };
        }
        Ok(())
    }

    pub fn snapshot(&self) -> Value {
        serde_json::json!({
            "generation": self.generation,
            "seed": self.seed,
            "cells": self.cells.iter().map(|cell| serde_json::json!({
                "color": cell.color,
                "seq": cell.seq
            })).collect::<Vec<_>>()
        })
    }

    pub fn packed_snapshot(&self) -> Result<Value, BoardError> {
        if self.cells.len() != SIZE * SIZE || self.generation > MAX_SAFE_INTEGER {
            return Err(BoardError::Generation);
        }
        let mut bytes = Vec::with_capacity(SIZE * SIZE * 3);
        let mut sequence = 0;
        for cell in &self.cells {
            let color = cell.color.as_bytes();
            if color.len() != 7 || color[0] != b'#' || !color[1..].iter().all(u8::is_ascii_hexdigit)
            {
                return Err(BoardError::Color);
            }
            if cell.seq > MAX_SAFE_INTEGER {
                return Err(BoardError::Sequence);
            }
            for pair in color[1..].as_chunks::<2>().0 {
                let hex = std::str::from_utf8(pair).map_err(|_| BoardError::Color)?;
                bytes.push(u8::from_str_radix(hex, 16).map_err(|_| BoardError::Color)?);
            }
            sequence = sequence.max(cell.seq);
        }
        Ok(serde_json::json!({
            "generation": self.generation,
            "seed": self.seed,
            "seq": sequence,
            "colors": STANDARD.encode(bytes),
        }))
    }
}

fn gradient(seed: u32) -> Vec<u32> {
    let mut state = seed ^ SEED_SALT;
    if state == 0 {
        state = ZERO_STATE;
    }
    let mut next = || {
        state ^= state << 13;
        state ^= state >> 17;
        state ^= state << 5;
        state
    };
    let count = 2 + (next() & 1) as usize;
    std::iter::once(0)
        .chain((1..count).map(|_| next() & 0x00ff_ffff))
        .collect()
}

fn colorize(luma: u8, stops: &[u32]) -> String {
    let scaled = usize::from(luma) * (stops.len() - 1);
    let segment = (scaled / 255).min(stops.len() - 2);
    let amount = (scaled - segment * 255) as u32;
    let from = stops[segment];
    let to = stops[segment + 1];
    let channels = (0..3)
        .map(|channel| {
            let shift = 16 - channel * 8;
            let start = (from >> shift) & 0xff;
            let end = (to >> shift) & 0xff;
            (start * (255 - amount) + end * amount + 127) / 255
        })
        .fold(0, |color, value| (color << 8) | value);
    format!("#{channels:06x}")
}
